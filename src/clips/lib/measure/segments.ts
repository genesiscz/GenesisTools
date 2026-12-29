import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { requireProviderMediaUrl } from "@app/video/clips/files";
import type { FetchText } from "@app/video/clips/hls";
import type { ClipProviderId } from "@app/video/clips/types";
import { partCandidates, readPartsPlaylist, segmentsOfRange } from "@app/video/clips/vod-parts";
import { abortableSleep, mapPool } from "@genesiscz/utils/async";
import type { HlsMediaPlaylist } from "@genesiscz/utils/hls/playlist";
import { fetchWithCheckedRedirects } from "@genesiscz/utils/http/checked-response";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import type { Track } from "../signals/tracks";
import type { ScreenZone } from "../signals/types";
import { glanceAt } from "./glance";
import { makeTextSheets, type TextSheets } from "./text-sheets";
import { firstPictureEnd } from "./ts-picture";

const ATTEMPTS = 3;
const TIMEOUT_MS = 60_000;
/** The first picture of a segment is as large as about this much of the stream; a larger one is asked for in full. */
const HEAD_SEC = 0.35;
const LEAST_HEAD_BYTES = 64 * 1024;

export type Segment = ReturnType<typeof segmentsOfRange>[number];

export interface Playlist {
    provider: ClipProviderId;
    segments: Segment[];
    initUri: string | null;
    /** What the first picture of a segment is expected to take. */
    headBytes: number;
}

export async function readSegments({
    url,
    provider,
    bitsPerSec,
    fetchPlaylist,
    signal,
}: {
    url: string;
    provider: ClipProviderId;
    bitsPerSec: number;
    fetchPlaylist: FetchText;
    signal?: AbortSignal;
}): Promise<Playlist> {
    const playlist: HlsMediaPlaylist | null = await readPartsPlaylist({ url, fetchPlaylist, signal });

    if (!playlist) {
        throw new Error("The site serves this recording in one piece, so its picture cannot be read in parts");
    }

    return {
        provider,
        segments: segmentsOfRange(playlist, { fromSec: 0, toSec: Number.POSITIVE_INFINITY }),
        initUri: playlist.initUri ?? null,
        headBytes: Math.max(LEAST_HEAD_BYTES, Math.round((bitsPerSec / 8) * HEAD_SEC)),
    };
}

async function fetchBytes({
    uris,
    provider,
    head,
    signal,
}: {
    uris: readonly string[];
    provider: ClipProviderId;
    /** Only this many bytes from the start. */
    head?: number;
    signal?: AbortSignal;
}): Promise<Uint8Array | null> {
    for (const url of uris) {
        for (let attempt = 1; ; attempt++) {
            const timeout = AbortSignal.timeout(TIMEOUT_MS);

            try {
                const { response } = await fetchWithCheckedRedirects({
                    url,
                    init: {
                        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
                        headers: head ? { Range: `bytes=0-${head - 1}` } : undefined,
                    },
                    validate: (value) => {
                        requireProviderMediaUrl(value, provider);
                    },
                });

                if (response.ok) {
                    return await response.bytes();
                }

                await response.body?.cancel();

                if ([403, 404, 410].includes(response.status)) {
                    break;
                }

                throw new Error(`HTTP ${response.status}`);
            } catch (error) {
                signal?.throwIfAborted();

                if (attempt === ATTEMPTS) {
                    throw error;
                }

                logger.debug({ error, attempt }, "[clips] a part of a recording failed");
                await abortableSleep(1000 * attempt, signal);
            }
        }
    }

    return null;
}

const idsSchema = z.object({ streams: z.array(z.object({ codec_type: z.string(), id: z.string().optional() })) });

/**
 * Names the picture and the sound by their id in the stream. Where Twitch muted some music, its parts have a data stream
 * in the first place, and a list that pairs the streams by their order then reads that as the sound.
 */
async function streamsOf(part: string, signal?: AbortSignal): Promise<string[]> {
    const raw = await runVideoCommand({
        command: ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,id", "-of", "json", part],
        signal,
        timeoutMs: 30_000,
    });
    const { streams } = idsSchema.parse(SafeJSON.parse(raw, { strict: true }));
    return ["video", "audio"].flatMap((type) => {
        const id = streams.find((stream) => stream.codec_type === type)?.id;
        return id ? ["stream", `exact_stream_id ${id}`] : [];
    });
}

/** The bytes up to the end of the first picture of a segment, which is a whole one: every segment starts with a key frame. */
async function firstPicture(segment: Segment, { playlist, signal }: { playlist: Playlist; signal?: AbortSignal }) {
    const { provider, headBytes } = playlist;
    const uris = partCandidates(segment.uri);
    const head = await fetchBytes({ uris, provider, head: headBytes, signal });

    if (!head) {
        return { bytes: null, loaded: 0 };
    }

    const end = firstPictureEnd(head);

    if (end) {
        return { bytes: head.subarray(0, end), loaded: head.length };
    }

    const whole = await fetchBytes({ uris, provider, signal });
    return { bytes: whole, loaded: head.length + (whole?.length ?? 0) };
}

/** Segments of a recording on this disk, each at its place in time. */
export interface Parts {
    /** Only the first picture of each segment. */
    readonly headsOnly: boolean;
    readonly fromSec: number;
    readonly toSec: number;
    /** What came over the network. */
    readonly bytes: number;
    /** The sound or the picture as one file that the app can open. */
    file(what: "sound" | "picture", signal?: AbortSignal): Promise<string>;
    /** One quick look at every frame. */
    glance(options: { zones: readonly ScreenZone[]; threads: number; signal?: AbortSignal }): Promise<Track[]>;
    /** The zones of a game cut out of the picture every few seconds, for the reader of texts. */
    sheets(options: SheetsOptions): Promise<TextSheets>;
}

interface SheetsOptions {
    zones: readonly ScreenZone[];
    everySec: number;
    threads: number;
    signal?: AbortSignal;
}

/**
 * Loads neighbouring segments. With `headsOnly` it takes only the first picture of each, a fifth to a tenth of the bytes:
 * enough to see who sits there and how he usually looks.
 */
export async function loadParts({
    playlist,
    segments,
    dir,
    headsOnly = false,
    jobs = 8,
    signal,
}: {
    playlist: Playlist;
    segments: readonly Segment[];
    dir: string;
    headsOnly?: boolean;
    jobs?: number;
    signal?: AbortSignal;
}): Promise<Parts | null> {
    mkdirSync(dir, { recursive: true });
    const { provider } = playlist;
    const init = playlist.initUri ? await fetchBytes({ uris: [playlist.initUri], provider, signal }) : null;
    // A part that needs an init file is no MPEG-TS, and its first picture has no place that is easy to find.
    const heads = headsOnly && !init;
    const names = new Map<number, string>();
    let loaded = 0;

    await mapPool({
        items: [...segments],
        jobs,
        signal,
        task: async (segment) => {
            const { bytes, loaded: got } = heads
                ? await firstPicture(segment, { playlist, signal })
                : await fetchBytes({ uris: partCandidates(segment.uri), provider, signal }).then((bytes) => ({
                      bytes,
                      loaded: bytes?.length ?? 0,
                  }));
            loaded += got;

            if (bytes) {
                const name = `part-${segment.index}.${init ? "mp4" : "ts"}`;
                writeFileSync(join(dir, name), init ? Buffer.concat([init, bytes]) : bytes);
                names.set(segment.index, name);
            }
        },
    });
    signal?.throwIfAborted();
    // The list gives each part its place, so a part that the site lost leaves a hole and shifts nothing.
    const present = segments.filter((segment) => names.has(segment.index));
    const last = segments.at(-1);

    if (!last || present.length === 0) {
        return null;
    }

    const streams = init ? [] : await streamsOf(join(dir, names.get(present[0].index) ?? ""), signal);
    const writeList = (name: string, lengthOf: (segment: Segment, i: number) => number): string => {
        const path = join(dir, name);
        const lines = present.flatMap((segment, i) => [
            `file '${names.get(segment.index)}'`,
            `duration ${lengthOf(segment, i).toFixed(3)}`,
        ]);
        writeFileSync(path, ["ffconcat version 1.0", ...streams, ...lines, ""].join("\n"));
        return path;
    };
    const lists = {
        placed: writeList("parts.txt", ({ fromSec, durationSec }, i) =>
            present[i + 1] ? present[i + 1].fromSec - fromSec : durationSec
        ),
        closed: writeList("closed.txt", ({ durationSec }) => durationSec),
    };
    const hasHoles = last.index - present[0].index + 1 > present.length;
    return new SavedParts(lists, present, heads, hasHoles, last.fromSec + last.durationSec, loaded);
}

/** The app reads the packets of a sound one behind the other, so a hole in it would move everything that follows. */
const SILENCE_IN_HOLES = ["-af", "aresample=async=1:min_hard_comp=0.1:first_pts=0", "-c:a", "aac", "-b:a", "128k"];

const JOIN = {
    sound: { name: "sound.m4a", args: ["-vn", "-c:a", "copy"] },
    holes: { name: "sound.m4a", args: ["-vn", ...SILENCE_IN_HOLES] },
    picture: { name: "picture.mp4", args: ["-an", "-c:v", "copy"] },
    // A picture that was cut off behind itself has no neighbour, so it is written as a picture and not copied.
    heads: { name: "pictures.mov", args: ["-an", "-fps_mode", "passthrough", "-c:v", "mjpeg", "-q:v", "3"] },
} as const;

/** The parts of a list as one movie whose second 0 is the start of the first one. */
class SavedParts implements Parts {
    readonly fromSec: number;

    constructor(
        /** Each part at its place in time, or one behind the other without what lies between them. */
        private readonly lists: { placed: string; closed: string },
        private readonly present: readonly Segment[],
        readonly headsOnly: boolean,
        /** The site no longer had one of the parts in the middle. */
        private readonly hasHoles: boolean,
        readonly toSec: number,
        readonly bytes: number
    ) {
        this.fromSec = present[0].fromSec;
    }

    private inputOf(list: string): string[] {
        return ["-f", "concat", "-safe", "0", "-i", list];
    }

    private joinOf(what: "sound" | "picture"): keyof typeof JOIN {
        if (what === "sound") {
            return this.hasHoles ? "holes" : "sound";
        }

        return this.headsOnly ? "heads" : "picture";
    }

    async file(what: "sound" | "picture", signal?: AbortSignal): Promise<string> {
        const { name, args } = JOIN[this.joinOf(what)];
        const path = join(dirname(this.lists.placed), name);
        await runVideoCommand({
            command: [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-nostdin",
                ...(this.headsOnly ? ["-skip_frame", "nokey"] : []),
                ...this.inputOf(this.lists.placed),
                ...args,
                path,
            ],
            signal,
            timeoutMs: 10 * 60_000,
        });
        return path;
    }

    glance(options: { zones: readonly ScreenZone[]; threads: number; signal?: AbortSignal }): Promise<Track[]> {
        return glanceAt({ input: this.inputOf(this.lists.placed), ...options });
    }

    sheets(options: SheetsOptions): Promise<TextSheets> {
        const { placed, closed } = this.lists;
        return makeTextSheets({ input: this.inputOf(closed), parts: this.present, dir: dirname(placed), ...options });
    }
}
