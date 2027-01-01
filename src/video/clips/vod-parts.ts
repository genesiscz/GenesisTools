import { mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { abortableSleep, mapPool } from "@genesiscz/utils/async";
import { formatTimecode } from "@genesiscz/utils/format";
import {
    type HlsByteRange,
    type HlsMediaPlaylist,
    type HlsSegment,
    parsePlaylist,
} from "@genesiscz/utils/hls/playlist";
import { fetchWithCheckedRedirects } from "@genesiscz/utils/http/checked-response";
import { logger } from "@genesiscz/utils/logger";
import { fileNamePart, requireProviderMediaUrl } from "./files";
import type { FetchText } from "./hls";
import { type DownloadProgress, progressCounter } from "./progress";
import type { ClipProviderId } from "./types";

const PART_ATTEMPTS = 4;
/** A part is about 10 MB, so only a dead connection takes this long. */
const PART_TIMEOUT_MS = 120_000;
/** An MPEG-TS file is packets of this size, each starting with the sync byte. */
const TS_PACKET_BYTES = 188;
const TS_SYNC_BYTE = 0x47;

/**
 * A stretch of the VOD without its own picture and sound (`lost`: the site no longer has the part), with silence for
 * sound (`muted`), or missing in the saved file although the site served every part (`gap`: the stream broke off there).
 */
export interface VodHole {
    kind: "lost" | "muted" | "gap";
    /** Seconds into the VOD. */
    fromSec: number;
    toSec: number;
}

export interface VodParts {
    /** A playlist of the parts on disk, for ffmpeg. */
    playlistPath: string;
    /** Where in the VOD the first part of the playlist starts. */
    startSec: number;
    holes: VodHole[];
}

interface PlacedSegment extends HlsSegment {
    index: number;
    fromSec: number;
}

/** The site answered that the part is not there; asking again does not help. */
class PartGoneError extends Error {}

/** The media playlist when its segments can be saved one by one: whole files or byte ranges, but not encrypted. */
export async function readPartsPlaylist({
    url,
    fetchPlaylist,
    signal,
}: {
    url: string;
    fetchPlaylist: FetchText;
    signal?: AbortSignal;
}): Promise<HlsMediaPlaylist | null> {
    const fetched = await fetchPlaylist(url, signal);
    const playlist = parsePlaylist(fetched.text, fetched.url || url);
    return playlist.kind === "media" && !playlist.encryption ? playlist : null;
}

/**
 * Twitch replaces the sound of a stretch with claimed music by silence and lists it as `12-unmuted.ts`, which its CDN
 * refuses; `12-muted.ts` is the file it serves. The part with sound is asked for first, in case it is still there.
 */
export function partCandidates(uri: string): string[] {
    const match = /^(.*\/\d+)-(?:un)?muted(\.\w+)(\?.*)?$/.exec(uri);

    if (!match) {
        return [uri];
    }

    const [, stem, ext, query = ""] = match;
    return ["", "-unmuted", "-muted"].map((mark) => `${stem}${mark}${ext}${query}`);
}

function partPrefix(index: number): string {
    return `${String(index).padStart(6, "0")}-`;
}

function isMuted(name: string): boolean {
    return /-muted\.\w+$/.test(name);
}

/** Saves one part under its final name only when all of it arrived and it is what its name says. */
async function fetchPart({
    url,
    range,
    path,
    provider,
    signal,
}: {
    url: string;
    range?: HlsByteRange;
    path: string;
    provider: ClipProviderId;
    signal?: AbortSignal;
}): Promise<number> {
    const timeout = AbortSignal.timeout(PART_TIMEOUT_MS);
    const { response } = await fetchWithCheckedRedirects({
        url,
        init: {
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            ...(range ? { headers: { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } } : {}),
        },
        validate: (value) => {
            requireProviderMediaUrl(value, provider);
        },
    });

    if (!response.ok) {
        await response.body?.cancel();
        const message = `HTTP ${response.status}`;
        throw [403, 404, 410].includes(response.status) ? new PartGoneError(message) : new Error(message);
    }

    const answer = await response.bytes();
    // A server that does not know ranges answers 200 with the whole file.
    const whole = range !== undefined && response.status === 200;
    const body = whole ? answer.subarray(range.offset, range.offset + range.length) : answer;
    const promised = range?.length ?? Number(response.headers.get("content-length") ?? body.length);

    if (body.length === 0 || body.length !== promised) {
        throw new Error(`${body.length} of ${promised} bytes arrived`);
    }

    if (extname(path) === ".ts" && (body[0] !== TS_SYNC_BYTE || body.length % TS_PACKET_BYTES !== 0)) {
        throw new Error("the answer is no MPEG-TS video");
    }

    const partial = `${path}.partial`;
    writeFileSync(partial, body);
    renameSync(partial, path);
    return body.length;
}

/** The part from the first candidate the site still has, with retries; null when the site has none of them. */
async function fetchFirstCandidate({
    uris,
    range,
    prefix,
    partsDir,
    provider,
    signal,
}: {
    uris: string[];
    range?: HlsByteRange;
    prefix: string;
    partsDir: string;
    provider: ClipProviderId;
    signal?: AbortSignal;
}): Promise<{ name: string; bytes: number } | null> {
    for (const url of uris) {
        const file = basename(new URL(url).pathname);
        const ext = extname(file);
        const name = `${prefix}${fileNamePart(basename(file, ext))}${ext === ".ts" ? ext : `.${fileNamePart(ext.slice(1))}`}`;

        for (let attempt = 1; ; attempt++) {
            try {
                return { name, bytes: await fetchPart({ url, range, path: join(partsDir, name), provider, signal }) };
            } catch (error) {
                signal?.throwIfAborted();

                if (error instanceof PartGoneError) {
                    logger.debug({ part: name, error }, "VOD part is not on the site");
                    break;
                }

                logger.debug({ part: name, attempt, error }, "VOD part failed");

                if (attempt === PART_ATTEMPTS) {
                    throw error;
                }

                await abortableSleep(1000 * 2 ** (attempt - 1), signal);
            }
        }
    }

    return null;
}

/** Neighbouring and overlapping holes of one kind are one hole. */
export function joinHoles(holes: VodHole[]): VodHole[] {
    const joined: VodHole[] = [];

    for (const hole of holes.toSorted((a, b) => a.fromSec - b.fromSec)) {
        const last = joined.at(-1);

        if (last?.kind === hole.kind && hole.fromSec - last.toSec < 0.01) {
            last.toSec = Math.max(last.toSec, hole.toSec);
        } else {
            joined.push({ ...hole });
        }
    }

    return joined;
}

/** The segments that hold `fromSec`..`toSec`, each with its place in the VOD. */
export function segmentsOfRange(
    playlist: HlsMediaPlaylist,
    { fromSec, toSec }: { fromSec: number; toSec: number }
): PlacedSegment[] {
    let at = 0;
    return playlist.segments
        .map((segment, index) => {
            const placed = { ...segment, index, fromSec: at };
            at += segment.durationSec;
            return placed;
        })
        .filter((segment) => segment.fromSec < toSec && segment.fromSec + segment.durationSec > fromSec);
}

/** Bytes of the parts an earlier run left in `partsDir`. */
export function savedPartsBytes(partsDir: string): number {
    return [...savedParts(partsDir).values()].reduce((sum, part) => sum + part.bytes, 0);
}

/** Finished parts by their number; a file cut off by a crash of the Mac fails the packet check and is fetched again. */
function savedParts(partsDir: string): Map<string, { name: string; bytes: number }> {
    mkdirSync(partsDir, { recursive: true });
    const parts = new Map<string, { name: string; bytes: number }>();

    for (const name of readdirSync(partsDir)) {
        const prefix = /^(?:\d{6}|init)-/.exec(name)?.[0];
        const bytes = prefix && !name.endsWith(".partial") ? statSync(join(partsDir, name)).size : 0;

        if (prefix && bytes > 0 && (extname(name) !== ".ts" || bytes % TS_PACKET_BYTES === 0)) {
            parts.set(prefix, { name, bytes });
        }
    }

    return parts;
}

/**
 * Saves the segments of a range as files in `partsDir`, several at once, and writes a playlist of them. Finished parts
 * of an earlier run stay. A part the site no longer has becomes a `lost` hole; any other failure stops the run after
 * its retries, and the next run goes on from the parts on disk.
 */
export async function downloadVodParts({
    playlist,
    provider,
    fromSec,
    toSec,
    partsDir,
    jobs,
    cutFromSec,
    keepsParts = true,
    signal,
    onProgress,
}: {
    playlist: HlsMediaPlaylist;
    provider: ClipProviderId;
    fromSec: number;
    toSec: number;
    partsDir: string;
    jobs: number;
    /**
     * Where the caller's cut starts. The playlist then begins after the last lost part at or before it: ffmpeg seeks by
     * the lengths the playlist names, so a part left out before the cut would move the cut later.
     */
    cutFromSec?: number;
    /** The folder is still there for the next run; false when the caller removes it. */
    keepsParts?: boolean;
    signal?: AbortSignal;
    onProgress?: (progress: DownloadProgress) => void;
}): Promise<VodParts> {
    const wanted = segmentsOfRange(playlist, { fromSec, toSec });
    const parts = savedParts(partsDir);
    const known = wanted.flatMap((segment) => parts.get(partPrefix(segment.index)) ?? []);
    const progress = progressCounter({
        unit: "parts",
        total: wanted.length,
        resumed: known.length,
        resumedBytes: known.reduce((sum, part) => sum + part.bytes, 0),
        report: onProgress,
    });

    if (playlist.initUri && !parts.has("init-")) {
        const init = await fetchFirstCandidate({
            uris: [playlist.initUri],
            range: playlist.initRange,
            prefix: "init-",
            partsDir,
            provider,
            signal,
        });

        if (!init) {
            throw new Error("The site no longer has the first part, which every other part needs");
        }

        parts.set("init-", init);
    }

    await mapPool({
        items: wanted.filter((segment) => !parts.has(partPrefix(segment.index))),
        jobs,
        signal,
        task: async (segment) => {
            const prefix = partPrefix(segment.index);

            try {
                const part = await fetchFirstCandidate({
                    uris: partCandidates(segment.uri),
                    range: segment.byteRange,
                    prefix,
                    partsDir,
                    provider,
                    signal,
                });

                if (part) {
                    parts.set(prefix, part);
                }

                progress.add(1, part?.bytes ?? 0);
            } catch (error) {
                signal?.throwIfAborted();
                const reason = error instanceof Error ? error.message : String(error);
                throw new Error(
                    `The part at ${formatTimecode(segment.fromSec)} failed ${PART_ATTEMPTS} times (${reason})${keepsParts ? `. The finished parts are kept in ${partsDir}: run the same command again to go on` : ""}`,
                    { cause: error }
                );
            }
        },
    });
    signal?.throwIfAborted();

    const holes: VodHole[] = [];
    const lines = [
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        `#EXT-X-TARGETDURATION:${Math.ceil(playlist.targetDurationSec)}`,
        "#EXT-X-PLAYLIST-TYPE:VOD",
    ];
    const init = parts.get("init-");

    if (init) {
        lines.push(`#EXT-X-MAP:URI="${init.name}"`);
    }

    const lastLostBefore =
        cutFromSec === undefined
            ? -1
            : wanted.findLastIndex((segment) => segment.fromSec <= cutFromSec && !parts.has(partPrefix(segment.index)));
    let startSec: number | null = null;

    for (const [position, segment] of wanted.entries()) {
        const span = { fromSec: segment.fromSec, toSec: segment.fromSec + segment.durationSec };
        const part = parts.get(partPrefix(segment.index));

        if (!part) {
            holes.push({ kind: "lost", ...span });
            continue;
        }

        if (isMuted(part.name)) {
            holes.push({ kind: "muted", ...span });
        }

        if (position < lastLostBefore) {
            continue;
        }

        startSec ??= segment.fromSec;

        if (segment.discontinuity) {
            lines.push("#EXT-X-DISCONTINUITY");
        }

        lines.push(`#EXTINF:${segment.durationSec},`, part.name);
    }

    if (startSec === null) {
        throw new Error("The site has none of the parts any more");
    }

    lines.push("#EXT-X-ENDLIST", "");
    const playlistPath = join(partsDir, "parts.m3u8");
    writeFileSync(playlistPath, lines.join("\n"));
    progress.joining();
    return { playlistPath, startSec, holes: joinHoles(holes) };
}
