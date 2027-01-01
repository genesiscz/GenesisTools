import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { mapPool } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import { holesOf, type MediaHole, sayHoles } from "@genesiscz/utils/video/holes";
import { readMediaFacts } from "@genesiscz/utils/video/media-facts";
import { regularFileBytes, writeThenPublish } from "./files";
import { type ManifestClip, providerSection, readManifest, updateManifestFile } from "./manifest";
import type { ClipProvider } from "./types";
import { writeWholeClip } from "./whole-clip";

/** A repaired file may be this much shorter than the old one, whose header counted its holes too. */
const SHORTER_SEC = 0.5;

/**
 * `whole` nothing is missing; `holes` parts are missing; `repaired` it was loaded again and is whole now; `kept` it has
 * holes and could not be loaded again, so the old file stays; `gone` the manifest names it, the folder does not have it;
 * `unreadable` it is no movie.
 */
export type ClipFileState = "whole" | "holes" | "repaired" | "kept" | "gone" | "unreadable";

export interface CheckedClipFile {
    clipId: string;
    title: string;
    file: string;
    state: ClipFileState;
    /** What was missing before a repair. */
    holes: MediaHole[];
    /** How much of the clip the site itself has, when its page names more. */
    siteSec?: number;
    /** Why it was kept or could not be read. */
    error?: string;
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The quality one file was saved with; a record written before `files` knows it for its primary file only. */
function recordedQuality(clip: ManifestClip, file: string): string | null {
    return clip.files[file]?.quality ?? (file === clip.file ? clip.quality : null) ?? null;
}

/** True when the manifest names another size for the file, as after a repair that stopped before its record. */
function isStale(clip: ManifestClip, file: string, bytes: number): boolean {
    const primary = file === clip.file;
    const recorded = clip.files[file]?.bytes ?? (primary ? clip.bytes : undefined);
    return recorded !== bytes || (primary && clip.bytes !== bytes);
}

/** One record at a time, so a stopped run leaves a manifest that the next repair can bring up to date. */
async function recordFile({
    provider,
    dir,
    clipId,
    file,
    siteSec,
}: {
    provider: ClipProvider;
    dir: string;
    clipId: string;
    file: string;
    siteSec?: number;
}): Promise<void> {
    await updateManifestFile({
        dir,
        change: (manifest) => {
            const record = providerSection(manifest, provider.id).clips[clipId];

            if (record) {
                const bytes = regularFileBytes(join(dir, file));
                const quality = recordedQuality(record, file);
                record.files[file] = { bytes, quality, recordedAt: new Date().toISOString(), siteSec };
                record.bytes = record.file === file ? bytes : record.bytes;
            }
        },
    });
}

/**
 * Loads the clip again beside the old file, which it replaces only when the new one is whole and not shorter. Returns how
 * much of the clip the site has, when that is less than its page says: loading it a third time would bring no more.
 */
async function loadAgain({
    provider,
    clip,
    file,
    path,
    signal,
}: {
    provider: ClipProvider;
    clip: ManifestClip;
    file: string;
    path: string;
    signal?: AbortSignal;
}): Promise<number | undefined> {
    const known = provider.clipQualities ? (recordedQuality(clip, file) ?? undefined) : undefined;
    const page = await provider.fetchClip(clip.id, signal);
    const media = await provider.clipMedia({ clip: page, quality: known, signal });
    let siteSec: number | undefined;
    await writeThenPublish({
        output: path,
        force: true,
        write: async (part) => {
            siteSec = await writeWholeClip({
                provider,
                url: media.url,
                output: part,
                lengthSec: page.durationSec,
                signal,
            });
            const [before, after] = await Promise.all(
                [path, part].map(async (input) => (await readMediaFacts({ input, signal })).durationSec ?? 0)
            );

            if (after < before - SHORTER_SEC) {
                throw new Error(
                    `The site has only ${after.toFixed(1)} s of this clip now, and the file has ${before.toFixed(1)} s`
                );
            }
        },
    });
    return siteSec !== undefined && siteSec < page.durationSec - SHORTER_SEC ? siteSec : undefined;
}

async function checkFile({
    provider,
    dir,
    clip,
    file,
    repair,
    signal,
}: {
    provider: ClipProvider;
    dir: string;
    clip: ManifestClip;
    file: string;
    repair: boolean;
    signal?: AbortSignal;
}): Promise<CheckedClipFile> {
    const path = join(dir, file);
    const row = { clipId: clip.id, title: clip.title, file, holes: [] as MediaHole[] };

    if (!existsSync(path)) {
        return { ...row, state: "gone" };
    }

    try {
        // The site's length, because a file that stops early holds no packet that would show it.
        row.holes = await holesOf(path, { lengthSec: clip.files[file]?.siteSec ?? clip.durationSec, signal });
    } catch (error) {
        signal?.throwIfAborted();
        logger.warn({ error, file }, "A saved clip cannot be read");
        return { ...row, state: "unreadable", error: reasonOf(error) };
    }

    if (row.holes.length === 0) {
        if (repair && isStale(clip, file, regularFileBytes(path))) {
            await recordFile({ provider, dir, clipId: clip.id, file, siteSec: clip.files[file]?.siteSec });
        }

        return { ...row, state: "whole" };
    }

    if (!repair) {
        return { ...row, state: "holes" };
    }

    let siteSec: number | undefined;

    try {
        siteSec = await loadAgain({ provider, clip, file, path, signal });
    } catch (error) {
        signal?.throwIfAborted();
        logger.debug({ error, provider: provider.id, clip: clip.id, file }, "A clip with holes keeps its old file");
        return { ...row, state: "kept", error: reasonOf(error) };
    }

    await recordFile({ provider, dir, clipId: clip.id, file, siteSec });
    return { ...row, state: "repaired", siteSec };
}

interface ClipFilesRun {
    provider: ClipProvider;
    dir: string;
    jobs: number;
    signal?: AbortSignal;
    onFile?: (row: CheckedClipFile, done: number, total: number) => void;
}

interface ClipFilesRead {
    files: CheckedClipFile[];
    unrecorded: string[];
}

async function readClipFiles({
    provider,
    dir,
    repair,
    jobs,
    signal,
    onFile,
}: ClipFilesRun & { repair: boolean }): Promise<ClipFilesRead> {
    const clips = Object.values(providerSection(readManifest(dir), provider.id).clips);
    const items = clips.flatMap((clip) =>
        [...new Set([...(clip.file ? [clip.file] : []), ...Object.keys(clip.files)])].map((file) => ({ clip, file }))
    );
    const recorded = new Set(items.map((item) => item.file));
    const unrecorded = readdirSync(dir).filter(
        (name) => provider.clipIdFromFileName(name) !== null && !recorded.has(name)
    );
    let done = 0;
    const files = await mapPool({
        items,
        jobs,
        signal,
        task: async (item) => {
            const row = await checkFile({ provider, dir, ...item, repair, signal });
            done++;
            onFile?.(row, done, items.length);
            return row;
        },
    });
    signal?.throwIfAborted();
    return { files, unrecorded };
}

/** Reads every clip file that the folder's manifest names and says which ones miss a part. It changes nothing. */
export function checkClipFiles(run: ClipFilesRun): Promise<ClipFilesRead> {
    return readClipFiles({ ...run, repair: false });
}

/** The same read; it loads the files with holes again and brings the records of the whole ones up to date. */
export function repairClipFiles(run: ClipFilesRun): Promise<ClipFilesRead> {
    return readClipFiles({ ...run, repair: true });
}

/** What a person reads beside the file. */
export function sayCheck({ state, holes, siteSec, error }: CheckedClipFile): string {
    const said = holes.length > 0 ? sayHoles(holes) : "";
    const all = siteSec === undefined ? "" : `. The site has only its first ${siteSec.toFixed(1)} s`;
    return {
        whole: "whole",
        holes: said,
        repaired: `loaded again; before, ${said}${all}`,
        kept: `the old file stays, ${said}. ${error ?? ""}`,
        gone: "the manifest names it, but it is not in the folder",
        unreadable: `cannot be read: ${error ?? ""}`,
    }[state];
}
