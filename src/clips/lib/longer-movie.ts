import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import type { ClipProvider } from "@app/video/clips/types";
import { downloadVodPart } from "@app/video/clips/vod";
import { writeWholeClip } from "@app/video/clips/whole-clip";
import { logger } from "@genesiscz/utils/logger";
import { holesOf } from "@genesiscz/utils/video/holes";
import { probeVideo } from "@genesiscz/utils/video/probe";
import { z } from "zod";
import { alignLevels } from "./align";
import type { Clip } from "./clip";
import { readJsonFile, writeJsonFile } from "./json-file";
import { soundLevels } from "./loudness";
import { clipDir } from "./paths";
import { listPrepareFiles } from "./prepare/state";
import { providerOfUrl } from "./sites";
import { downloadYoutubeSection } from "./youtube";

/** Loaded beyond what is asked, so that the next drag of the same edge finds its seconds there. */
export const SPARE_SEC = 10;

export interface Range {
    fromSec: number;
    toSec: number;
}

/** A stretch of the recording as a file. */
export interface LoadedPart {
    path: string;
    durationSec: number;
    width: number;
    height: number;
    /** The second of this file at which the clip's own movie begins. */
    clipStartsAtSec: number;
    /** The recording is gone, and this file is all there is of the moment. */
    isAll?: boolean;
}

export type LoadLonger = (
    clip: Clip,
    range: Range,
    options: { dir: string; quality?: string; signal?: AbortSignal }
) => Promise<LoadedPart>;

/** Coarse levels find the place, fine ones its frame. */
const COARSE = 4;
const FINE_SEC = 0.005;
/** How far the sound may lie from where the numbers say: a viewer's clip is placed to the segment of its stream. */
const REACH_SEC = { recording: 3, viewersClip: 12 };

export interface Source {
    path: string;
    /** Where the file begins, on the clock of the recording. */
    fromSec: number;
    isAll: boolean;
    reachSec: number;
}

/**
 * The viewer's own clip that ours was cut from. It is longer than what the director took of it, and it stays when the
 * site has deleted the recording. The file of it that lies on this Mac comes first, but one that lost parts only when
 * the site has the clip no more.
 */
export async function viewersClip(
    clip: Clip,
    id: string,
    { provider, dir, signal }: { provider: ClipProvider; dir: string; signal?: AbortSignal }
): Promise<Source> {
    const path = join(dir, "viewer.mp4");
    const known = listPrepareFiles()
        .flatMap((file) => file.clips)
        .find((item) => item.clipId === clip.id)?.file;

    const saved = known && existsSync(known.path) && known.path.endsWith(".mp4") ? known : null;
    const source = { path, isAll: true, reachSec: REACH_SEC.viewersClip };

    if (saved && (await holesOf(saved.path, { signal })).length === 0) {
        copyFileSync(saved.path, path, constants.COPYFILE_FICLONE);
        return { ...source, fromSec: saved.atSec };
    }

    try {
        const page = await provider.fetchClip(id, signal);
        const media = await provider.clipMedia({ clip: page, signal });
        await writeWholeClip({ provider, url: media.url, output: path, lengthSec: page.durationSec, signal });
        return { ...source, fromSec: page.vodOffsetSec ?? clip.source.fromSec };
    } catch (error) {
        signal?.throwIfAborted();

        if (!saved || !saysGone(error)) {
            throw error;
        }

        logger.debug({ error, clip: clip.id }, "[clips] the site has this clip no more, so the file with holes stays");
        copyFileSync(saved.path, path, constants.COPYFILE_FICLONE);
        return { ...source, fromSec: saved.atSec };
    }
}

async function fromSite(
    clip: Clip,
    url: string,
    range: Range,
    { dir, quality, signal }: { dir: string; quality?: string; signal?: AbortSignal }
): Promise<Source> {
    const provider = CLIP_PROVIDERS[providerOfUrl(url) ?? "twitch"];
    const target = provider.parseTarget(url);
    const isClip = target.kind === "clip";

    if (target.kind === "channel") {
        throw new Error("The clip names no recording");
    }

    try {
        const vod = isClip
            ? await provider.vodOfClip(await provider.fetchClip(target.id, signal), signal)
            : await provider.fetchVod(target.id, signal);
        const playback = await provider.vodPlayback({ vod, quality, signal });
        const part = await downloadVodPart({
            vod,
            playback,
            fromSec: range.fromSec,
            toSec: Math.min(range.toSec, playback.durationSec),
            outDir: dir,
            force: false,
            fetchPlaylist: provider.fetchPlaylist,
            jobs: 4,
            signal,
        });
        const reachSec = isClip ? REACH_SEC.viewersClip : REACH_SEC.recording;
        return { path: part.output, fromSec: range.fromSec, isAll: false, reachSec };
    } catch (error) {
        signal?.throwIfAborted();

        if (!isClip || !saysGone(error)) {
            throw error;
        }

        logger.debug({ error, clip: clip.id }, "[clips] no recording, so the viewer's clip gives what it has");
        return viewersClip(clip, target.id, { provider, dir, signal });
    }
}

async function fromYoutube(
    url: string,
    range: Range,
    { dir, quality, signal }: { dir: string; quality?: string; signal?: AbortSignal }
): Promise<Source> {
    const path = join(dir, "movie.mp4");
    const maxHeight = quality ? Number.parseInt(quality, 10) || undefined : undefined;
    await downloadYoutubeSection({ url, ...range, output: path, maxHeight, signal });
    return { path, fromSec: range.fromSec, isAll: false, reachSec: REACH_SEC.recording };
}

function placeIn(levels: readonly number[], other: readonly number[], near: { guessSec: number; reachSec: number }) {
    const coarse = (fine: readonly number[]) =>
        Array.from({ length: Math.floor(fine.length / COARSE) }, (_, index) => {
            const part = fine.slice(index * COARSE, (index + 1) * COARSE);
            return part.reduce((sum, db) => sum + db, 0) / COARSE;
        });
    const found = alignLevels({ levels: coarse(levels), other: coarse(other), windowSec: FINE_SEC * COARSE, ...near });
    const frame =
        found?.sure &&
        alignLevels({ levels, other, windowSec: FINE_SEC, guessSec: found.offsetSec, reachSec: FINE_SEC * COARSE });
    return frame ? { ...frame, sure: true } : found;
}

/** Where the clip's own movie begins in another file of the same moment, as far as the sound says it. */
export async function placeOf(clip: Clip, { path, fromSec, reachSec }: Source, signal?: AbortSignal) {
    const [levels, other] = await Promise.all(
        [clip.movie, path].map((movie) => soundLevels({ path: movie, windowSec: FINE_SEC, signal }))
    );
    return placeIn(levels, other, { guessSec: clip.source.fromSec - fromSec, reachSec });
}

/** A stretch of the recording that the clip comes from, or all of the viewer's clip when the recording is gone. */
export async function loadSource(
    clip: Clip,
    range: Range,
    options: { dir: string; quality?: string; signal?: AbortSignal }
): Promise<Source> {
    const { url, site } = clip.source;

    if (!url) {
        throw new Error("The clip names no recording");
    }

    return site === "youtube" ? fromYoutube(url, range, options) : fromSite(clip, url, range, options);
}

/**
 * Loads a longer stretch of the clip's recording, in one piece: two pieces that are joined have a seam in the sound, and
 * a site does not start each piece on the same frame. Where the old movie lies in the new one is heard from the sound
 * and not believed from the clock.
 */
export const loadLonger: LoadLonger = async (clip, range, options) => {
    const { signal } = options;
    const source = await loadSource(clip, range, options);
    const info = await probeVideo({ input: source.path, hdr: "allow", signal });
    const heard = await placeOf(clip, source, signal);

    if (source.reachSec === REACH_SEC.viewersClip && !heard?.sure) {
        throw new Error("The place of this clip in the recording was not found");
    }

    return {
        path: source.path,
        durationSec: info.durationUs / 1e6,
        width: info.displayWidth || info.width,
        height: info.displayHeight || info.height,
        clipStartsAtSec: heard?.sure ? heard.offsetSec : clip.source.fromSec - source.fromSec,
        isAll: source.isAll,
    };
};

/** One longer piece lies ready beside a clip that a person opened, or the reason why there is none. */
const aheadSchema = z.discriminatedUnion("state", [
    z.object({
        version: z.literal(1),
        state: z.literal("ready"),
        /** The stretch of the recording in it. */
        fromSec: z.number(),
        toSec: z.number(),
        /** The clip that it was measured against; another start means another movie. */
        clipFromSec: z.number(),
        path: z.string(),
        durationSec: z.number(),
        width: z.number(),
        height: z.number(),
        clipStartsAtSec: z.number(),
        isAll: z.boolean().default(false),
    }),
    z.object({ version: z.literal(1), state: z.literal("gone"), why: z.string() }),
]);
export type Ahead = z.infer<typeof aheadSchema>;

const aheadDir = (clip: Clip) => join(clipDir(clip.id), "longer");
const aheadFile = (clip: Clip) => join(aheadDir(clip), "longer.json");

/** What lies ready for this clip. A piece that was measured against an older movie of it does not count. */
export function readAhead(clip: Clip): Ahead | null {
    const saved = readJsonFile(aheadFile(clip), aheadSchema);

    if (saved?.state === "ready") {
        return saved.clipFromSec === clip.source.fromSec && existsSync(saved.path) ? saved : null;
    }

    return saved ?? null;
}

export const GONE = "The recording cannot be loaded any more, so the clip keeps its seconds.";

/** Whether an error says that the site has no such recording, and not that the network was away. */
export const saysGone = (error: unknown) =>
    error instanceof Error && /not found|gone|no vod|subscriber|expired|removed|404/i.test(error.message);

/** Loads some seconds more on both sides before anybody asks, once for each movie of the clip. */
export async function loadAhead(
    clip: Clip,
    { load = loadLonger, height, signal }: { load?: LoadLonger; height: number; signal?: AbortSignal }
): Promise<Ahead | null> {
    if (!clip.source.url || clip.source.site === "file" || readAhead(clip)) {
        return readAhead(clip);
    }

    const dir = aheadDir(clip);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const range = { fromSec: Math.max(0, clip.source.fromSec - SPARE_SEC), toSec: clip.source.toSec + SPARE_SEC };

    try {
        const part = await load(clip, range, { dir, quality: `${height}p`, signal });
        return writeJsonFile(aheadFile(clip), aheadSchema, {
            version: 1,
            state: "ready",
            ...part,
            fromSec: clip.source.fromSec - part.clipStartsAtSec,
            toSec: clip.source.fromSec - part.clipStartsAtSec + part.durationSec,
            clipFromSec: clip.source.fromSec,
        });
    } catch (error) {
        rmSync(dir, { recursive: true, force: true });
        signal?.throwIfAborted();

        if (!saysGone(error)) {
            throw error;
        }

        logger.debug({ error, clip: clip.id }, "[clips] nothing more of a clip can be loaded");
        return saveGone(clip);
    }
}

/** Nothing more will come for this clip, so nobody asks the site again. */
export function saveGone(clip: Clip): Ahead {
    mkdirSync(aheadDir(clip), { recursive: true });
    return writeJsonFile(aheadFile(clip), aheadSchema, { version: 1, state: "gone", why: GONE });
}

/** The piece that lies ready, when it holds the asked seconds in the quality of the clip. It is the caller's then. */
export function takeAhead(clip: Clip, asked: Range, height: number): LoadedPart | null {
    const ready = readAhead(clip);
    const fits =
        ready?.state === "ready" &&
        ready.height === height &&
        ready.fromSec <= asked.fromSec + 0.05 &&
        ready.toSec >= asked.toSec - 0.05;
    return fits ? ready : null;
}

export function forgetAhead(clip: Clip): void {
    rmSync(aheadDir(clip), { recursive: true, force: true });
}

/** The longer piece with the asked seconds: the one that lies ready, else a new one with some seconds to spare. */
export async function longerPiece(
    clip: Clip,
    asked: Range,
    { load = loadLonger, height, signal }: { load?: LoadLonger; height: number; signal?: AbortSignal }
): Promise<LoadedPart> {
    const ready = takeAhead(clip, asked, height);

    if (ready) {
        return ready;
    }

    const dir = mkdtempSync(join(dirname(clip.movie), ".longer-"));
    const { fromSec, toSec } = clip.source;
    const range = {
        fromSec: Math.max(0, asked.fromSec < fromSec ? asked.fromSec - SPARE_SEC : fromSec),
        toSec: asked.toSec > toSec ? asked.toSec + SPARE_SEC : toSec,
    };

    try {
        const part = await load(clip, range, { dir, quality: `${height}p`, signal });
        const path = join(dirname(clip.movie), ".longer.mp4");
        renameSync(part.path, path);
        return { ...part, path };
    } catch (error) {
        signal?.throwIfAborted();
        throw saysGone(error) ? new Error(GONE) : error;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
