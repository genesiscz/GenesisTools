import { existsSync, readFileSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatBytes, formatTimecode } from "@genesiscz/utils/format";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { slugify } from "@genesiscz/utils/string";
import { firstPictureSec, holesOf } from "@genesiscz/utils/video/holes";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import { discardParts, partsDirFor } from "../stream/download";
import {
    copyToMp4Command,
    fileNamePart,
    mp4FileName,
    regularFileBytes,
    requireProviderMediaUrl,
    writeThenPublish,
} from "./files";
import type { FetchText } from "./hls";
import type { DownloadProgress } from "./progress";
import type { Vod, VodPlayback } from "./types";
import { downloadVodParts, joinHoles, readPartsPlaylist, savedPartsBytes, type VodHole } from "./vod-parts";

/** Free space left on the disk after the estimated file, so a whole VOD never fills it. */
const DISK_RESERVE_BYTES = 2 * 1024 ** 3;
/**
 * The bitrate assumed when the playlist names none (a VOD URL that is already a media playlist): above what Kick and
 * Twitch serve for 1080p60 (about 6 to 8 Mbit/s), so the estimate errs on the large side.
 */
const UNKNOWN_BITRATE_BPS = 12_000_000;

/** A cut this long is saved part by part, so a stopped download goes on where it was; a shorter one is one ffmpeg copy. */
const PARTS_FROM_SEC = 10 * 60;

/** A cut with a gap is made once more: ffmpeg reads the network itself and says nothing about a lost part. */
const CUT_LOADS = 2;
/** More than one part of a playlist: the sites make them 10 seconds long. */
const LEAD_SEC = 12;
/** A shorter rest beside a lost part is the drift between the playlist's clock and the video's. */
const DRIFT_SEC = 1;
/** Nobody sees a shorter black start. */
const BLACK_START_SEC = 0.05;

export interface VodPartResult {
    output: string;
    status: "saved" | "exists";
    bytes: number;
    /**
     * Stretches the site no longer has, or serves without sound, or that the stream itself does not have. Null: a file
     * that was cut before the holes were written down, so nobody knows.
     */
    holes: VodHole[] | null;
}

const holeRecordSchema = z.object({
    version: z.literal(1),
    /** The size of the file the holes were found in: another file under the same name has no record. */
    bytes: z.number(),
    holes: z.array(
        z.object({ kind: z.enum(["lost", "muted", "gap"]), fromSec: z.number(), toSec: z.number() }).strict()
    ),
});

const holeRecordPath = (output: string) => `${output}.holes.json`;

function writeHoles(output: string, bytes: number, holes: VodHole[]): void {
    writeFileSync(holeRecordPath(output), SafeJSON.stringify({ version: 1, bytes, holes }));
}

function readHoles(output: string, bytes: number): VodHole[] | null {
    const path = holeRecordPath(output);

    if (!existsSync(path)) {
        return null;
    }

    try {
        const record = holeRecordSchema.parse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));
        return record.bytes === bytes ? record.holes : null;
    } catch (error) {
        logger.warn({ error, path }, "The record of the holes of a cut could not be read");
        return null;
    }
}

/** `1-02-03`, with milliseconds when the boundary has them (`1-02-03.250`), so two different cuts never share a name. */
function stamp(sec: number): string {
    const totalMs = Math.round(sec * 1000);
    const base = formatTimecode(Math.floor(totalMs / 1000)).replaceAll(":", "-");
    const ms = totalMs % 1000;
    return ms === 0 ? base : `${base}.${String(ms).padStart(3, "0")}`;
}

/**
 * `<channel>-<YYYY-MM-DD>-<title>-<VOD id>[-<from>_<to>]-<quality>.mp4`; a rerun of the same cut finds its file. The
 * range is left out only for the whole VOD (`fromSec` 0 and `toSec` at the playlist's end).
 */
export function vodPartFileName({
    vod,
    fromSec,
    toSec,
    playbackDurationSec,
    quality,
}: {
    vod: Vod;
    fromSec: number;
    toSec: number;
    playbackDurationSec: number;
    quality: string;
}): string {
    const whole = fromSec <= 0 && toSec >= playbackDurationSec;
    return mp4FileName([
        fileNamePart(vod.channel),
        fileNamePart(vod.startedAt.slice(0, 10)),
        slugify(vod.title).slice(0, 60),
        fileNamePart(vod.id),
        whole ? "" : `${stamp(fromSec)}_${stamp(toSec)}`,
        fileNamePart(quality),
    ]);
}

/** The stretches of `gap` that no lost part of `known` explains. */
export function unexplained(gap: VodHole, known: readonly VodHole[]): VodHole[] {
    let rest = [gap];

    for (const lost of known.filter((hole) => hole.kind === "lost")) {
        rest = rest.flatMap((piece) =>
            lost.toSec <= piece.fromSec || lost.fromSec >= piece.toSec
                ? [piece]
                : [
                      { ...piece, toSec: lost.fromSec },
                      { ...piece, fromSec: lost.toSec },
                  ].filter((left) => left.toSec - left.fromSec >= DRIFT_SEC)
        );
    }

    return rest;
}

/** What is missing in the saved file and is not one of the `known` holes, in seconds of the VOD. */
async function gapsOf({
    output,
    fromSec,
    toSec,
    known,
    signal,
}: {
    output: string;
    fromSec: number;
    toSec: number;
    known: readonly VodHole[];
    signal?: AbortSignal;
}): Promise<VodHole[]> {
    const holes = await holesOf(output, { lengthSec: toSec - fromSec, signal });
    const gaps = holes.flatMap((hole) =>
        unexplained({ kind: "gap", fromSec: fromSec + hole.fromSec, toSec: fromSec + hole.toSec }, known)
    );

    return joinHoles(gaps);
}

/**
 * Cuts a range out of a playlist and answers what is missing in it, in seconds of the VOD.
 *
 * The playlist's lengths and the clock inside the video drift apart (1.8 s after two and a half hours, seen 2026-12-28).
 * For a start in that stretch ffmpeg opens a part that begins after it, so the file is black at first. The next try then
 * reads from one part earlier.
 */
export async function cutPlaylist({
    input,
    output,
    cut,
    vodFromSec,
    known = [],
    local = false,
    signal,
    timeoutMs,
}: {
    input: string;
    output: string;
    /** In seconds of the playlist. */
    cut: { fromSec: number; lengthSec: number };
    /** Where the cut starts in the VOD. */
    vodFromSec: number;
    known?: readonly VodHole[];
    local?: boolean;
    signal?: AbortSignal;
    timeoutMs: number;
}): Promise<VodHole[]> {
    let gaps: VodHole[] = [];
    let leadSec = 0;

    for (let load = 1; load <= CUT_LOADS; load++) {
        await runVideoCommand({
            command: copyToMp4Command({ input, output, cut: { ...cut, leadSec }, local }),
            signal,
            timeoutMs,
        });
        gaps = await gapsOf({ output, fromSec: vodFromSec, toSec: vodFromSec + cut.lengthSec, known, signal });

        if (gaps.length === 0 && (await firstPictureSec(output, { signal })) < BLACK_START_SEC) {
            break;
        }

        leadSec = Math.min(LEAD_SEC, cut.fromSec);
    }

    if (gaps.length > 0) {
        logger.warn({ output, gaps }, "A saved cut misses parts that the site served");
    }

    return gaps;
}

/**
 * Cuts `fromSec`..`toSec` of the VOD into an MP4 with `ffmpeg -ss … -t … -c copy`, so the cut starts at the
 * keyframe at or before `fromSec`. ffmpeg writes into a private folder and the file takes its final name only after
 * ffmpeg exits 0 (see `writeThenPublish`); a failed or cancelled short cut leaves nothing behind. From 10 minutes on,
 * the VOD's segments are first saved in `<output>.parts/` (see `downloadVodParts`), which a stopped run leaves for the
 * next one and which goes to the `tools rm` trash once the file is there. Refuses a cut whose estimated size (variant
 * bitrate times length, a high bitrate when the playlist names none), for a long cut twice that, does not fit on the
 * disk with 2 GB to spare.
 */
export async function downloadVodPart({
    vod,
    playback,
    fromSec,
    toSec,
    outDir,
    force,
    fetchPlaylist,
    jobs,
    signal,
    onProgress,
}: {
    vod: Vod;
    playback: VodPlayback;
    fromSec: number;
    toSec: number;
    outDir: string;
    force: boolean;
    fetchPlaylist: FetchText;
    /** Parts fetched at once. */
    jobs: number;
    signal?: AbortSignal;
    onProgress?: (progress: DownloadProgress) => void;
}): Promise<VodPartResult> {
    const name = vodPartFileName({
        vod,
        fromSec,
        toSec,
        playbackDurationSec: playback.durationSec,
        quality: playback.variantName,
    });
    const output = join(outDir, name);
    const present = force ? 0 : regularFileBytes(output);

    if (present > 0) {
        return { output, status: "exists", bytes: present, holes: readHoles(output, present) };
    }

    const lengthSec = toSec - fromSec;
    const partsDir = partsDirFor(output);
    const playlist =
        lengthSec >= PARTS_FROM_SEC
            ? await readPartsPlaylist({ url: playback.variantUrl, fetchPlaylist, signal })
            : null;
    const bitsPerSec = playback.bandwidth > 0 ? playback.bandwidth : UNKNOWN_BITRATE_BPS;
    // The parts and the joined file are on the disk together for a while.
    const estimate = playlist
        ? Math.max(0, (bitsPerSec / 8) * lengthSec * 2 - savedPartsBytes(partsDir))
        : (bitsPerSec / 8) * lengthSec;
    const disk = statfsSync(outDir);
    const free = disk.bavail * disk.bsize;

    if (estimate + DISK_RESERVE_BYTES > free) {
        const assumed = playback.bandwidth > 0 ? "" : " (the playlist names no bitrate, so 12 Mbit/s is assumed)";
        throw new Error(
            `The cut needs about ${formatBytes(estimate)}${assumed} plus 2 GB to spare, and the disk has ${formatBytes(free)} free; cut a shorter range (--from, --to) or pick a lower --quality`
        );
    }

    // A CDN copy runs far faster than real time; the length itself is a deadline no healthy copy reaches.
    const timeoutMs = Math.max(10 * 60_000, lengthSec * 1000);

    if (playlist) {
        const parts = await downloadVodParts({
            playlist,
            provider: vod.provider,
            fromSec: Math.max(0, fromSec - LEAD_SEC),
            toSec,
            partsDir,
            jobs,
            cutFromSec: fromSec,
            signal,
            onProgress,
        });
        const { playlistPath, startSec } = parts;
        const holes = parts.holes.filter((hole) => hole.toSec > fromSec);
        const whole = fromSec <= 0 && toSec >= playback.durationSec;
        // When the site lost the start of the range, the file begins at the first part it still has.
        const beginSec = Math.max(fromSec, startSec);
        const cut = { fromSec: beginSec - startSec, lengthSec: toSec - beginSec };
        let gaps: VodHole[] = [];
        const joined = await writeThenPublish({
            output,
            force,
            write: async (part) => {
                const file = { input: playlistPath, output: part, local: true };

                if (!whole) {
                    gaps = await cutPlaylist({ ...file, cut, vodFromSec: beginSec, known: holes, signal, timeoutMs });
                    return;
                }

                await runVideoCommand({ command: copyToMp4Command(file), signal, timeoutMs });
                gaps = await gapsOf({ output: part, fromSec: beginSec, toSec, known: holes, signal });
            },
        });
        discardParts(partsDir);
        const size = statSync(output).size;
        logger.debug({ provider: vod.provider, vod: vod.id, output, fromSec, toSec, size, holes }, "VOD parts joined");

        // "exists": another run published first, and the file and its record are that run's.
        if (joined !== "saved") {
            return { output, status: joined, bytes: size, holes: readHoles(output, size) };
        }

        const missing = [...holes, ...gaps];
        writeHoles(output, size, missing);
        return { output, status: joined, bytes: size, holes: missing };
    }

    const input = requireProviderMediaUrl(playback.variantUrl, vod.provider);
    let gaps: VodHole[] = [];
    const status = await writeThenPublish({
        output,
        force,
        write: async (part) => {
            const cut = { fromSec, lengthSec };
            gaps = await cutPlaylist({ input, output: part, cut, vodFromSec: fromSec, signal, timeoutMs });
        },
    });
    const bytes = statSync(output).size;
    logger.debug({ provider: vod.provider, vod: vod.id, output, fromSec, toSec, bytes, status }, "VOD part saved");

    if (status !== "saved") {
        return { output, status, bytes, holes: readHoles(output, bytes) };
    }

    writeHoles(output, bytes, gaps);
    return { output, status, bytes, holes: gaps };
}
