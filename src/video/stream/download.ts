import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { abortableSleep, allOrAbort, retry } from "@genesiscz/utils/async";
import {
    deriveSegmentTemplate,
    type HlsMediaPlaylist,
    type SegmentUriTemplate,
    segmentUri,
} from "@genesiscz/utils/hls/playlist";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { loadSignal, mayStartChild, noteChild, stopSignal } from "@genesiscz/utils/process/child-scope";
import {
    defaultRuleContext,
    kickDrainer,
    loadRmConfig,
    moveToTrash,
    resolveTarget,
    rmCallerFromRuntime,
} from "@genesiscz/utils/rm";
import { type JoinTracksInput, joinTracks } from "@genesiscz/utils/video/join-tracks";
import { z } from "zod";
import {
    fetchPlaylist,
    headersFor,
    PlaylistHttpError,
    type ResolvedMedia,
    resolveMedia,
    resolveSplitTracks,
    type SplitTracks,
    type StreamSource,
    safeUrl,
} from "./source";

const SEGMENT_TIMEOUT_MS = 120_000;
const SEGMENT_ATTEMPTS = 4;
/** Consecutive 404/410 answers for the playlist that mean the stream is over. */
const GONE_POLLS = 3;
const SEGMENT_FILE = /^seg-(\d+)\.[a-z0-9]+$/i;
const TRACK_KINDS = ["video", "audio"] as const;
type TrackKind = (typeof TRACK_KINDS)[number];
/** When two tracks report at once, the busiest phase wins. */
const PHASE_ORDER: StreamProgress["phase"][] = ["retrying", "downloading", "probing", "waiting", "stitching"];
/** How long ffmpeg may take to finish a remux after its whole input arrived. */
const REMUX_EXIT_TIMEOUT_MS = 10 * 60_000;

const stateSchema = z.object({
    version: z.literal(1),
    source: z.object({
        playlistUrl: z.string(),
        headers: z.record(z.string(), z.string()),
        page: z.string().optional(),
    }),
    mediaUrl: z.string(),
    /** How segment URIs are named, kept so a resume can fetch gaps after the playlist itself is gone. */
    template: z.object({ prefix: z.string(), suffix: z.string(), width: z.number() }).nullable().optional(),
    /** Sequence numbers the CDN answered 404 or 410 for in the last run. A resume asks for them once more. */
    gone: z.array(z.number()),
    ended: z.boolean(),
    /** The --quality the parts were downloaded at, so a resume without one picks the same variant. */
    quality: z.string().optional(),
    updatedAt: z.string(),
});

export type StreamState = z.infer<typeof stateSchema>;

export interface StreamProgress {
    phase: "probing" | "downloading" | "waiting" | "retrying" | "stitching";
    downloaded: number;
    queued: number;
    gone: number;
    bytes: number;
    newestSequence: number | null;
}

export interface StreamDownloadResult {
    /** Null when the run stopped before stitching (Ctrl-C, or nothing downloaded). */
    output: string | null;
    partsDir: string;
    segments: number;
    firstSequence: number | null;
    lastSequence: number | null;
    /** Sequence numbers between the first and the last segment that are not on disk. */
    gaps: number[];
    /** Every segment the CDN answered 404 or 410 for, those before the first and after the last kept one included. */
    gone: number[];
    /** Segments that still failed after the retries (network, 403, 5xx): nothing was stitched, and a rerun retries them. */
    failed: number[];
    /** The `tools rm` batch the parts folder went to once the file was complete; null while the parts are kept. */
    partsTrashBatch?: string | null;
    downloadedThisRun: number;
    bytesThisRun: number;
    ended: boolean;
    aborted: boolean;
}

class SegmentHttpError extends Error {
    constructor(readonly status: number) {
        super(`HTTP ${status}`);
        this.name = "SegmentHttpError";
    }
}

/** Origin and path: a refreshed signed query is the same stream, another host is not. */
function streamIdentity(url: string): string {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
}

function isGoneStatus(status: number): boolean {
    return status === 404 || status === 410;
}

export function partsDirFor(output: string): string {
    return `${output}.parts`;
}

function segmentPath({ partsDir, sequence, uri }: { partsDir: string; sequence: number; uri: string }): string {
    const ext = extname(new URL(uri).pathname).toLowerCase() || ".ts";
    return join(partsDir, `seg-${String(sequence).padStart(10, "0")}${ext}`);
}

export async function readState(partsDir: string): Promise<StreamState | null> {
    const path = join(partsDir, "state.json");

    if (!existsSync(path)) {
        return null;
    }

    const parsed = stateSchema.safeParse(SafeJSON.parse(await readFile(path, "utf8"), { strict: true }));

    if (!parsed.success) {
        throw new Error(`${path} is not a stream state this version reads: ${parsed.error.issues[0]?.message}`);
    }

    return parsed.data;
}

/**
 * The state holds the request headers (cookies included), so only the owner may read it. It is written beside and
 * renamed over the old one, so a run killed mid-write leaves the previous state, never a cut one.
 */
async function writeState(partsDir: string, state: StreamState): Promise<void> {
    state.updatedAt = new Date().toISOString();
    const path = join(partsDir, "state.json");
    await writeFile(`${path}.tmp`, SafeJSON.stringify(state, null, 2), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
}

async function segmentsOnDisk(partsDir: string): Promise<Map<number, string>> {
    const found = new Map<number, string>();

    for (const name of await readdir(partsDir)) {
        const match = SEGMENT_FILE.exec(name);

        if (match) {
            found.set(Number(match[1]), join(partsDir, name));
        }
    }

    return found;
}

/**
 * Wanted segments by sequence number. Workers take the oldest or the newest; `next` waits until one is added. A
 * segment a worker holds stays out of the queue until `finish`, so a live poll that lists it again cannot hand it to a
 * second worker writing the same file.
 */
export class SegmentQueue {
    private readonly wanted = new Map<number, string>();
    /** The wanted sequences in ascending order from `head`; workers take from either end, so no take scans the queue. */
    private order: number[] = [];
    private head = 0;
    private readonly inFlight = new Set<number>();
    private wakers: (() => void)[] = [];
    private closed = false;

    get size(): number {
        return this.wanted.size;
    }

    add(sequence: number, uri: string): void {
        if (this.closed || this.inFlight.has(sequence)) {
            return;
        }

        if (!this.wanted.has(sequence)) {
            this.insertOrdered(sequence);
        }

        this.wanted.set(sequence, uri);
        this.wake();
    }

    finish(sequence: number): void {
        this.inFlight.delete(sequence);
    }

    close(): void {
        this.closed = true;
        this.wake();
    }

    async next(newestFirst: boolean): Promise<{ sequence: number; uri: string } | null> {
        while (true) {
            if (this.wanted.size > 0) {
                const sequence = (newestFirst ? this.order.pop() : this.order[this.head++]) ?? 0;
                this.compact();
                const uri = this.wanted.get(sequence) ?? "";
                this.wanted.delete(sequence);
                this.inFlight.add(sequence);
                return { sequence, uri };
            }

            if (this.closed) {
                return null;
            }

            await new Promise<void>((resolve) => this.wakers.push(resolve));
        }
    }

    /** Binary search for the slot, then one splice: a backfill of 30,000 segments is 30,000 short searches. */
    private insertOrdered(sequence: number): void {
        let low = this.head;
        let high = this.order.length;

        while (low < high) {
            const middle = (low + high) >>> 1;

            if (this.order[middle] < sequence) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }

        this.order.splice(low, 0, sequence);
    }

    /** Drops the taken front once it is most of the array, so the array does not grow with every take. */
    private compact(): void {
        if (this.head > 1024 && this.head * 2 > this.order.length) {
            this.order = this.order.slice(this.head);
            this.head = 0;
        }
    }

    private wake(): void {
        const wakers = this.wakers;
        this.wakers = [];

        for (const waker of wakers) {
            waker();
        }
    }
}

async function downloadToFile({
    url,
    headers,
    path,
    signal,
}: {
    url: string;
    headers: Record<string, string>;
    path: string;
    signal: AbortSignal;
}): Promise<number> {
    const response = await fetch(url, {
        headers,
        signal: loadSignal(signal, SEGMENT_TIMEOUT_MS),
    });

    if (!response.ok) {
        await response.body?.cancel();
        throw new SegmentHttpError(response.status);
    }

    const partial = `${path}.part`;
    const bytes = await Bun.write(partial, response);

    if (bytes === 0) {
        throw new Error("empty segment");
    }

    await rename(partial, path);
    return bytes;
}

async function segmentExists({
    url,
    headersOf,
    signal,
}: {
    url: string;
    headersOf: (url: string) => Record<string, string>;
    signal: AbortSignal;
}): Promise<boolean> {
    const response = await fetch(url, {
        headers: { ...headersOf(url), range: "bytes=0-0" },
        signal: loadSignal(signal, 20_000),
    });
    await response.body?.cancel();

    if (response.ok) {
        return true;
    }

    if (isGoneStatus(response.status) || response.status === 403) {
        return false;
    }

    throw new SegmentHttpError(response.status);
}

/**
 * The oldest sequence number the CDN still serves, found by binary search below `below` (which exists). A live CDN
 * deletes the oldest segments first, so the served range is one contiguous run that ends at the live edge.
 */
async function findEarliestSegment({
    template,
    headersOf,
    below,
    signal,
}: {
    template: SegmentUriTemplate;
    headersOf: (url: string) => Record<string, string>;
    below: number;
    signal: AbortSignal;
}): Promise<number> {
    const exists = (sequence: number) => segmentExists({ url: segmentUri(template, sequence), headersOf, signal });

    if (below <= 0 || (await exists(0))) {
        return 0;
    }

    let missing = 0;
    let present = below;

    while (present - missing > 1) {
        const middle = Math.floor((missing + present) / 2);

        if (await exists(middle)) {
            present = middle;
        } else {
            missing = middle;
        }
    }

    return present;
}

/** Writes the segments in order: concatenated as they are for `.ts`, through `ffmpeg -c copy` for any other container. */
async function stitch({
    partsDir,
    output,
    signal,
}: {
    partsDir: string;
    output: string;
    signal: AbortSignal;
}): Promise<{ segments: number; first: number; last: number; gaps: number[] }> {
    const onDisk = await segmentsOnDisk(partsDir);
    const sequences = [...onDisk.keys()].sort((a, b) => a - b);

    if (sequences.length === 0) {
        throw new Error(`No segment in ${partsDir} to stitch`);
    }

    const first = sequences[0];
    const last = sequences[sequences.length - 1];
    const gaps: number[] = [];

    for (let sequence = first; sequence <= last; sequence++) {
        if (!onDisk.has(sequence)) {
            gaps.push(sequence);
        }
    }

    const init = (await readdir(partsDir)).find((name) => name.startsWith("init."));
    const files = [...(init ? [join(partsDir, init)] : []), ...sequences.map((sequence) => onDisk.get(sequence) ?? "")];
    const ext = extname(output);
    const staging = join(dirname(output), `${basename(output, ext)}.stitching${ext}`);
    const concatenate = ext.toLowerCase() === ".ts" && !init;
    logger.debug({ partsDir, output, segments: sequences.length, gaps: gaps.length, concatenate }, "Stitching stream");

    if (concatenate) {
        const writer = Bun.file(staging).writer();

        for (const file of files) {
            signal.throwIfAborted();
            writer.write(await Bun.file(file).bytes());
            await writer.flush();
        }

        await writer.end();
    } else {
        await remuxWithFfmpeg({ files, output: staging, signal });
    }

    await rename(staging, output);
    return { segments: sequences.length, first, last, gaps };
}

async function remuxWithFfmpeg({
    files,
    output,
    signal,
}: {
    files: string[];
    output: string;
    signal: AbortSignal;
}): Promise<void> {
    const command = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", "pipe:0", "-c", "copy"];

    if (/\.(mp4|m4v|mov)$/i.test(output)) {
        command.push("-movflags", "+faststart");
    }

    command.push(output);
    logger.debug({ command }, "ffmpeg remux started");
    let proc: Bun.Subprocess<"pipe", "ignore", "pipe">;

    mayStartChild();

    try {
        proc = Bun.spawn(command, { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
        noteChild(proc.pid);
    } catch (error) {
        logger.warn({ error }, "ffmpeg did not start");
        throw new Error("ffmpeg is needed for this container (brew install ffmpeg), or pass an --out ending in .ts");
    }

    const stderr = new Response(proc.stderr).text();
    const kill = () => proc.kill();
    signal.addEventListener("abort", kill, { once: true });

    try {
        for (const file of files) {
            signal.throwIfAborted();
            proc.stdin.write(await Bun.file(file).bytes());
            await proc.stdin.flush();
        }

        await proc.stdin.end();
    } catch (error) {
        // A half-fed ffmpeg may wait for more input forever, or finish a cut file; neither may be published.
        logger.warn({ error }, "Writing segments to ffmpeg failed");
        proc.kill();
        await proc.exited;
        signal.removeEventListener("abort", kill);
        throw error;
    }

    // stdin is closed, so ffmpeg only finishes the copy; a remux that stalls past this is killed.
    const deadline = setTimeout(kill, REMUX_EXIT_TIMEOUT_MS);
    const status = await proc.exited;
    clearTimeout(deadline);
    signal.removeEventListener("abort", kill);
    signal.throwIfAborted();

    if (status !== 0) {
        const tail = (await stderr).slice(-2000);
        logger.warn({ status, stderr: tail }, "ffmpeg remux failed");
        throw new Error(`ffmpeg exited ${status}: ${tail.trim() || "no message"}`);
    }
}

export interface StreamDownloadOptions {
    output: string;
    /** Undefined on a resume: the state in the parts folder names it. */
    source?: StreamSource;
    /** Undefined takes the quality of the parts already on disk, else `best`. */
    quality?: string;
    concurrency: number;
    idleTimeoutMs: number;
    /** The first wait before a failed segment is asked again; it doubles each time. */
    retryDelayMs?: number;
    /** How often a live playlist is read again; default the target duration, at least 1 s. */
    pollIntervalMs?: number;
    /** Keep `<out>.parts` after a complete download (default: it goes to the `tools rm` trash). */
    keepParts?: boolean;
    /** Where a complete download's parts folder goes; returns the trash batch. Tests pass a spy. */
    discardParts?: (partsDir: string) => string | null;
    /** Joins the two tracks of a stream whose audio is a separate playlist. Tests pass a spy. */
    joinTracks?: (input: JoinTracksInput) => Promise<unknown>;
    backfill: boolean;
    stitchOnly: boolean;
    signal: AbortSignal;
    onProgress?: (progress: StreamProgress) => void;
}

function stitchedResult({
    output,
    partsDir,
    stitched,
    gone,
    downloadedThisRun,
    bytesThisRun,
    ended,
}: {
    output: string;
    partsDir: string;
    stitched: { segments: number; first: number; last: number; gaps: number[] };
    gone: number[];
    downloadedThisRun: number;
    bytesThisRun: number;
    ended: boolean;
}): StreamDownloadResult {
    return {
        output,
        partsDir,
        segments: stitched.segments,
        firstSequence: stitched.first,
        lastSequence: stitched.last,
        gaps: stitched.gaps,
        gone,
        failed: [],
        downloadedThisRun,
        bytesThisRun,
        ended,
        aborted: false,
    };
}

export async function downloadStream(options: StreamDownloadOptions): Promise<StreamDownloadResult> {
    const { output, signal } = options;
    const partsDir = partsDirFor(output);
    await mkdir(partsDir, { recursive: true });
    const saved = await readState(partsDir);
    const source = options.source ?? saved?.source;
    const report = (phase: StreamProgress["phase"], extra: Partial<StreamProgress> = {}) =>
        options.onProgress?.({
            phase,
            downloaded: 0,
            queued: 0,
            gone: 0,
            bytes: 0,
            newestSequence: null,
            ...extra,
        });

    const tracksOnDisk = (await readState(partsDirFor(trackOutput(partsDir, "video")))) !== null;

    if (options.stitchOnly && tracksOnDisk && source) {
        return downloadSplitStream({ options, source, quality: saved?.quality ?? "best", partsDir, split: {} });
    }

    if (options.stitchOnly) {
        report("stitching");
        const stitched = await stitch({ partsDir, output, signal });
        return stitchedResult({
            output,
            partsDir,
            stitched,
            gone: saved?.gone ?? [],
            downloadedThisRun: 0,
            bytesThisRun: 0,
            ended: saved?.ended ?? false,
        });
    }

    if (!source) {
        throw new Error(`Nothing to resume in ${partsDir}: pass the HAR file or the playlist URL`);
    }

    const quality = options.quality ?? saved?.quality ?? "best";
    const split = await detectSplitTracks({ source, quality, partsDir, signal });

    if (split) {
        return downloadSplitStream({ options, source, quality, partsDir, split });
    }

    let resolved: ResolvedMedia | null = null;

    try {
        resolved = await resolveMedia({ source, quality, signal });
    } catch (error) {
        const goneWithParts =
            error instanceof PlaylistHttpError &&
            isGoneStatus(error.status) &&
            (await segmentsOnDisk(partsDir)).size > 0;

        if (!goneWithParts) {
            throw error;
        }

        logger.warn({ status: error.status }, "Playlist is gone; filling gaps from the saved template, then stitching");
    }

    if (saved && resolved && streamIdentity(saved.mediaUrl) !== streamIdentity(resolved.mediaUrl)) {
        throw new Error(
            `${partsDir} holds another stream (${safeUrl(saved.mediaUrl)}, now ${safeUrl(resolved.mediaUrl)}). Pass another --out, or the same --quality as before.`
        );
    }

    const playlist: HlsMediaPlaylist | null = resolved?.playlist ?? null;
    const template = playlist ? deriveSegmentTemplate(playlist.segments) : (saved?.template ?? null);
    const state: StreamState = {
        version: 1,
        source,
        mediaUrl: resolved?.mediaUrl ?? saved?.mediaUrl ?? source.playlistUrl,
        template,
        gone: [],
        ended: playlist === null,
        quality,
        updatedAt: "",
    };
    await writeState(partsDir, state);

    // Cookies and Authorization from the HAR go only to the origin they were captured for.
    const headersOf = (url: string) => headersFor(url, source);
    const done = new Set((await segmentsOnDisk(partsDir)).keys());
    const gone = new Set<number>();
    const failed = new Map<number, string>();
    const queue = new SegmentQueue();
    let newestSeen = -1;
    let downloadedThisRun = 0;
    let bytesThisRun = 0;
    let phase: StreamProgress["phase"] = "downloading";
    const progress = () =>
        report(phase, {
            downloaded: done.size,
            queued: queue.size,
            gone: gone.size,
            bytes: bytesThisRun,
            newestSequence: newestSeen >= 0 ? newestSeen : null,
        });
    const want = (sequence: number, uri: string) => {
        newestSeen = Math.max(newestSeen, sequence);

        if (!done.has(sequence)) {
            queue.add(sequence, uri);
        }
    };

    logger.debug(
        { template: template !== null, listed: playlist?.segments.length ?? null, onDisk: done.size },
        "Stream download planned"
    );

    if (!playlist && template && done.size > 0) {
        const sorted = [...done].sort((a, b) => a - b);

        for (let sequence = sorted[0]; sequence <= sorted[sorted.length - 1]; sequence++) {
            want(sequence, segmentUri(template, sequence));
        }
    }

    const firstListed = playlist?.segments[0]?.sequence;
    const playlistHasAll = playlist?.playlistType !== undefined || playlist?.mediaSequence === 0;

    if (playlist && options.backfill && template && firstListed !== undefined && !playlistHasAll) {
        report("probing");
        const earliest = await findEarliestSegment({ template, headersOf, below: firstListed, signal });
        logger.debug({ earliest, firstListed }, "Backfill range found");

        for (let sequence = earliest; sequence < firstListed; sequence++) {
            want(sequence, segmentUri(template, sequence));
        }
    }

    for (const segment of playlist?.segments ?? []) {
        want(segment.sequence, segment.uri);
    }

    if (playlist?.initUri) {
        const initPath = join(partsDir, `init${extname(new URL(playlist.initUri).pathname) || ".mp4"}`);

        if (!existsSync(initPath)) {
            await downloadToFile({
                url: playlist.initUri,
                headers: headersOf(playlist.initUri),
                path: initPath,
                signal,
            });
        }
    }

    progress();

    const worker = async (newestFirst: boolean) => {
        while (true) {
            const item = await queue.next(newestFirst);

            if (!item || stopSignal(signal)?.aborted) {
                return;
            }

            if (done.has(item.sequence)) {
                queue.finish(item.sequence);
                continue;
            }

            const path = segmentPath({ partsDir, sequence: item.sequence, uri: item.uri });

            try {
                const headers = headersOf(item.uri);
                const bytes = await retry(() => downloadToFile({ url: item.uri, headers, path, signal }), {
                    maxAttempts: SEGMENT_ATTEMPTS,
                    delay: options.retryDelayMs ?? 1000,
                    shouldRetry: (error) =>
                        !stopSignal(signal)?.aborted &&
                        !(error instanceof SegmentHttpError && isGoneStatus(error.status)),
                });
                done.add(item.sequence);
                failed.delete(item.sequence);
                downloadedThisRun++;
                bytesThisRun += bytes;
            } catch (error) {
                if (stopSignal(signal)?.aborted) {
                    return;
                }

                if (error instanceof SegmentHttpError && isGoneStatus(error.status)) {
                    gone.add(item.sequence);
                } else {
                    failed.set(item.sequence, item.uri);
                    logger.warn({ error, sequence: item.sequence }, "Segment failed after retries");
                }
            } finally {
                queue.finish(item.sequence);
            }

            progress();
        }
    };

    const runWorkers = () =>
        Promise.all(Array.from({ length: options.concurrency }, (_, index) => worker(index % 2 === 1)));

    const onAbort = () => queue.close();
    signal.addEventListener("abort", onAbort, { once: true });
    const workers = runWorkers();
    let ended = playlist?.ended ?? true;

    if (!ended && playlist) {
        ended = await followLivePlaylist({
            mediaUrl: state.mediaUrl,
            headers: headersOf(state.mediaUrl),
            intervalMs: options.pollIntervalMs ?? Math.max(1000, playlist.targetDurationSec * 1000),
            idleTimeoutMs: options.idleTimeoutMs,
            template,
            signal,
            want,
            newest: () => newestSeen,
            onPoll: (waiting) => {
                phase = waiting ? "waiting" : "downloading";
                progress();
            },
        });
    }

    queue.close();
    await workers;

    if (failed.size > 0 && !signal.aborted) {
        phase = "retrying";
        const retryQueue = [...failed.entries()];
        failed.clear();

        for (const [sequence, uri] of retryQueue) {
            const path = segmentPath({ partsDir, sequence, uri });

            try {
                bytesThisRun += await downloadToFile({ url: uri, headers: headersOf(uri), path, signal });
                done.add(sequence);
                downloadedThisRun++;
            } catch (error) {
                if (error instanceof SegmentHttpError && isGoneStatus(error.status)) {
                    gone.add(sequence);
                } else {
                    failed.set(sequence, uri);
                }
            }

            progress();
        }
    }

    signal.removeEventListener("abort", onAbort);
    state.gone = [...gone].sort((a, b) => a - b);
    state.ended = ended && !signal.aborted;
    await writeState(partsDir, state);
    logger.debug(
        { downloadedThisRun, bytesThisRun, gone: gone.size, failed: failed.size, ended, aborted: signal.aborted },
        "Stream download finished"
    );

    if (signal.aborted) {
        const onDisk = [...done].sort((a, b) => a - b);
        return {
            output: null,
            partsDir,
            segments: onDisk.length,
            firstSequence: onDisk[0] ?? null,
            lastSequence: onDisk[onDisk.length - 1] ?? null,
            gaps: [],
            gone: state.gone,
            failed: [...failed.keys()].sort((a, b) => a - b),
            downloadedThisRun,
            bytesThisRun,
            ended: false,
            aborted: true,
        };
    }

    if (failed.size > 0) {
        // Not gone, just failing (network, 403, 5xx): a stitched file would look complete and is not.
        const onDisk = [...done].sort((a, b) => a - b);
        return {
            output: null,
            partsDir,
            segments: onDisk.length,
            firstSequence: onDisk[0] ?? null,
            lastSequence: onDisk[onDisk.length - 1] ?? null,
            gaps: [],
            gone: state.gone,
            failed: [...failed.keys()].sort((a, b) => a - b),
            downloadedThisRun,
            bytesThisRun,
            ended,
            aborted: false,
        };
    }

    phase = "stitching";
    progress();
    const stitched = await stitch({ partsDir, output, signal });
    const result = stitchedResult({
        output,
        partsDir,
        stitched,
        gone: state.gone,
        downloadedThisRun,
        bytesThisRun,
        ended,
    });
    const complete = ended && stitched.gaps.length === 0 && state.gone.length === 0;

    if (complete && !options.keepParts) {
        result.partsTrashBatch = (options.discardParts ?? discardParts)(partsDir);
    }

    return result;
}

function trackOutput(partsDir: string, kind: TrackKind): string {
    return join(partsDir, `${kind}.ts`);
}

/**
 * The two tracks when the stream keeps its audio in a separate playlist. A rerun whose master playlist is gone still
 * resumes tracks already on disk from their own state (`{}`). Null for a one-track stream, and also when the master
 * cannot be read and no track is on disk, so `resolveMedia` reports that failure as before.
 */
async function detectSplitTracks({
    source,
    quality,
    partsDir,
    signal,
}: {
    source: StreamSource;
    quality: string;
    partsDir: string;
    signal: AbortSignal;
}): Promise<Partial<SplitTracks> | null> {
    const resumable = (await readState(partsDirFor(trackOutput(partsDir, "video")))) !== null;

    try {
        return (await resolveSplitTracks({ source, quality, signal })) ?? (resumable ? {} : null);
    } catch (error) {
        logger.debug({ error, resumable }, "Could not read the playlist to look for a separate audio track");
        return resumable ? {} : null;
    }
}

function mergeProgress(latest: Map<TrackKind, StreamProgress>): StreamProgress {
    const all = [...latest.values()];
    const sum = (pick: (progress: StreamProgress) => number) => all.reduce((total, p) => total + pick(p), 0);
    return {
        phase: PHASE_ORDER.find((phase) => all.some((progress) => progress.phase === phase)) ?? "probing",
        downloaded: sum((p) => p.downloaded),
        queued: sum((p) => p.queued),
        gone: sum((p) => p.gone),
        bytes: sum((p) => p.bytes),
        newestSequence: latest.get("video")?.newestSequence ?? null,
    };
}

/** One result for both tracks: the video's numbering, and every missing or failed number of either track. */
function mergeTrackResults({
    output,
    partsDir,
    video,
    audio,
}: {
    output: string;
    partsDir: string;
    video: StreamDownloadResult;
    audio: StreamDownloadResult;
}): StreamDownloadResult {
    const union = (a: number[], b: number[]) => [...new Set([...a, ...b])].sort((x, y) => x - y);
    return {
        output: video.output && audio.output ? output : null,
        partsDir,
        segments: video.segments,
        firstSequence: video.firstSequence,
        lastSequence: video.lastSequence,
        gaps: union(video.gaps, audio.gaps),
        gone: union(video.gone, audio.gone),
        failed: union(video.failed, audio.failed),
        downloadedThisRun: video.downloadedThisRun + audio.downloadedThisRun,
        bytesThisRun: video.bytesThisRun + audio.bytesThisRun,
        ended: video.ended && audio.ended,
        aborted: video.aborted || audio.aborted,
    };
}

/**
 * Downloads the video and the audio playlist at the same time, each as a stream of its own inside this download's
 * parts folder (with its own state, so each resumes alone), then joins them into the output without re-encoding.
 */
async function downloadSplitStream({
    options,
    source,
    quality,
    partsDir,
    split,
}: {
    options: StreamDownloadOptions;
    source: StreamSource;
    quality: string;
    partsDir: string;
    split: Partial<SplitTracks>;
}): Promise<StreamDownloadResult> {
    const state: StreamState = {
        version: 1,
        source,
        mediaUrl: source.playlistUrl,
        template: null,
        gone: [],
        ended: false,
        quality,
        updatedAt: "",
    };
    // The source and quality are saved once both tracks took them: a track that refuses a new source (its parts hold
    // another stream) throws before it reports, so a resume without a source still finds the stream of the parts.
    let saved: Promise<void> | null = null;
    const save = (): Promise<void> => {
        saved ??= writeState(partsDir, state);
        return saved;
    };
    const latest = new Map<TrackKind, StreamProgress>();
    // A failed track stops the other one, and both have ended before the error comes back.
    const [video, audio] = await allOrAbort({
        signal: options.signal,
        tasks: TRACK_KINDS.map(
            (kind) => (signal: AbortSignal) =>
                downloadStream({
                    ...options,
                    signal,
                    output: trackOutput(partsDir, kind),
                    source: split[kind],
                    quality,
                    keepParts: true,
                    onProgress: (progress) => {
                        latest.set(kind, progress);

                        if (latest.size === TRACK_KINDS.length) {
                            save().catch((error) => {
                                logger.debug(
                                    { error, partsDir },
                                    "The stream's state did not save; the download reports it"
                                );
                            });
                        }

                        options.onProgress?.(mergeProgress(latest));
                    },
                })
        ),
    });
    // A track stopped before it took the source leaves the saved state as it was.
    if (latest.size === TRACK_KINDS.length || (!video.aborted && !audio.aborted)) {
        await save();
    }

    const result = mergeTrackResults({ output: options.output, partsDir, video, audio });

    if (!result.output || result.aborted || result.failed.length > 0) {
        return { ...result, output: null };
    }

    options.onProgress?.({ ...mergeProgress(latest), phase: "stitching" });
    await (options.joinTracks ?? joinTracks)({
        video: trackOutput(partsDir, "video"),
        audio: trackOutput(partsDir, "audio"),
        output: options.output,
        signal: options.signal,
    });
    const complete = result.ended && result.gaps.length === 0 && result.gone.length === 0;

    if (complete && !options.keepParts) {
        result.partsTrashBatch = (options.discardParts ?? discardParts)(partsDir);
    }

    return result;
}

/**
 * Moves a finished download's parts folder to the `tools rm` trash, where `tools rm restore <batch>` brings it back
 * during the grace time. The folder is this tool's own work data, so it needs no approval. A failed move keeps the
 * folder and only logs it.
 */
export function discardParts(partsDir: string): string | null {
    try {
        const config = loadRmConfig();
        const caller = rmCallerFromRuntime();
        const ctx = defaultRuleContext(config, caller, process.cwd());
        const batch = moveToTrash([{ target: resolveTarget(partsDir, ctx.cwd), rule: "video-stream-parts" }], {
            config,
            caller,
            graceMinutes: config.grace.otherMinutes,
        });
        kickDrainer(config);
        logger.debug({ partsDir, batch: batch?.id }, "Parts folder moved to the trash");
        return batch?.id ?? null;
    } catch (error) {
        logger.warn({ error, partsDir }, "Could not move the parts folder to the trash; it stays");
        return null;
    }
}

/**
 * Re-reads a live media playlist every target duration and hands each new segment to `want`, filling a jump past the
 * newest known segment from the template. Returns true when the stream ended (ENDLIST, the playlist is gone, or no
 * new segment for `idleTimeoutMs`) and false when the run was cancelled.
 */
async function followLivePlaylist({
    mediaUrl,
    headers,
    intervalMs,
    idleTimeoutMs,
    template,
    signal,
    want,
    newest,
    onPoll,
}: {
    mediaUrl: string;
    headers: Record<string, string>;
    intervalMs: number;
    idleTimeoutMs: number;
    template: SegmentUriTemplate | null;
    signal: AbortSignal;
    want: (sequence: number, uri: string) => void;
    newest: () => number;
    onPoll: (waiting: boolean) => void;
}): Promise<boolean> {
    let lastNewAt = Date.now();
    let goneAnswers = 0;

    while (!signal.aborted) {
        try {
            await abortableSleep(intervalMs, signal);
        } catch {
            return false;
        }

        try {
            const playlist = await fetchPlaylist({ url: mediaUrl, headers, signal });
            goneAnswers = 0;

            if (playlist.kind !== "media") {
                throw new Error("The media playlist turned into a master playlist");
            }

            const before = newest();
            const firstListed = playlist.segments[0]?.sequence;

            if (template && firstListed !== undefined && before >= 0 && firstListed > before + 1) {
                logger.warn({ from: before + 1, to: firstListed - 1 }, "Live window jumped; filling from the template");

                for (let sequence = before + 1; sequence < firstListed; sequence++) {
                    want(sequence, segmentUri(template, sequence));
                }
            }

            for (const segment of playlist.segments) {
                want(segment.sequence, segment.uri);
            }

            if (newest() > before) {
                lastNewAt = Date.now();
            }

            onPoll(newest() === before);

            if (playlist.ended) {
                logger.debug({ newest: newest() }, "Playlist ended (EXT-X-ENDLIST)");
                return true;
            }
        } catch (error) {
            if (signal.aborted) {
                return false;
            }

            if (error instanceof PlaylistHttpError && isGoneStatus(error.status)) {
                goneAnswers++;

                if (goneAnswers >= GONE_POLLS) {
                    logger.debug({ status: error.status }, "Playlist is gone: the stream ended");
                    return true;
                }
            } else {
                logger.warn({ error }, "Live playlist poll failed");
            }
        }

        if (Date.now() - lastNewAt > idleTimeoutMs) {
            logger.debug({ idleTimeoutMs }, "No new segment within the idle timeout: treating the stream as ended");
            return true;
        }
    }

    return false;
}
