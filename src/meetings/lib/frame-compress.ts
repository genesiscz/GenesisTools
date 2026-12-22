import { createHash } from "node:crypto";
import {
    closeSync,
    existsSync,
    openSync,
    readdirSync,
    readFileSync,
    readSync,
    renameSync,
    type Stats,
    statSync,
    unlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { spawnToolDetached } from "@genesiscz/utils/cli";
import { cloneOrCopy } from "@genesiscz/utils/fs/clone";
import { checkImageDimensions } from "@genesiscz/utils/image/dimensions";
import {
    type CwebpOptions,
    cwebpInstalled,
    cwebpRunner,
    encodeWebp,
    isWebpOfSize,
    type WebpRunner,
} from "@genesiscz/utils/image/webp";
import { logger } from "@genesiscz/utils/logger";
import { type PowerState, readPowerState } from "@genesiscz/utils/macos/power";
import { type MeetingsConfig, MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import type { MeetingStore } from "@genesiscz/utils/meetings/record";
import { claimPidFile, clearPidFile, inspectPidFile } from "@genesiscz/utils/process/pidfile";
import { backgroundPrefix } from "@genesiscz/utils/process/priority";
import { CAPTURE_FILE_MODE } from "@genesiscz/utils/screen-recorder/frame-output";
import { RECORDING_MANIFEST } from "@genesiscz/utils/screen-recorder/library";
import { atomicWriteFileStreamed } from "@genesiscz/utils/storage/atomic-file";
import pLimit from "p-limit";
import {
    FRAME_INDEX_FILE,
    failedOcrRowsDue,
    OCR_FILE,
    ocrBacklog,
    ocrTextFiles,
    readIndexRows,
    SOURCE_FRAME_FILE,
} from "./frame-index";
import { OCR_MAX_ATTEMPTS, OCR_PID_FILE } from "./ocr-worker";
import { errorText, readRecorderState } from "./recorder-shared";

const { log } = logger.scoped("meetings-frame-compress");

export type FrameCompressionSettings = MeetingsConfig["global"]["capture"]["frameCompression"];

const FRAMES = "frames";
const WEBP = ".webp";
/** A WebP while it is written: no reader takes a dot file for a frame, and a run that died leaves only these. */
const PART = /^\..*\.webp\.part$/;
/** The files of a meeting folder whose rows name a frame by its file (`"file":"frames/<name>"`). */
const ROW_FILES = [FRAME_INDEX_FILE, OCR_FILE, RECORDING_MANIFEST] as const;
const ROW_FRAME = /("file":\s*"frames\/)([^"\\/]+)\.(?:jpe?g|png)"/gi;
/** The pid file, beside the meeting folders, of the one pass that runs on a store. */
export const FRAME_COMPRESS_PID_FILE = "frames-compress.pid";
/** cwebp runs at once: one run uses one core. */
export const FRAME_COMPRESS_JOBS = 4;
/**
 * The frames of one batch: their WebPs are written, their rows renamed and their originals removed before the next
 * batch starts, so the pass never needs room for a whole meeting's WebPs beside its JPEGs.
 */
export const FRAME_BATCH = 200;
const FRAME_NAME = /\.(?:jpe?g|png|webp)$/i;
/** The watcher looks for meetings to encode this often. */
const DUE_CHECK_MS = 10 * 60_000;

export const FRAME_COMPRESS_SKIPS = ["no-frames", "recording", "ocr-running", "ocr-pending", "recent"] as const;
export type FrameCompressSkip = (typeof FRAME_COMPRESS_SKIPS)[number];

/** The cwebp options of the frame pass, from its settings: the meeting pass and the store pass both take them here. */
export function frameCwebpOptions(settings: FrameCompressionSettings, background = false): CwebpOptions {
    return {
        sharpYuv: settings.sharpYuv,
        method: settings.method,
        ...(background ? { prefix: backgroundPrefix() } : {}),
    };
}

/** What the pass would do with one meeting now. */
export interface FrameCompressPlan {
    meetingId: string;
    /** The JPEG and PNG frames the meeting holds, by file name. */
    frames: string[];
    bytes: number;
    /** Why the pass leaves the meeting alone now; absent when it would encode `frames`. */
    skip?: FrameCompressSkip;
}

export interface FrameCompressResult {
    meetingId: string;
    skip?: FrameCompressSkip;
    /** Frames that are WebP now and whose original is gone. */
    frames: number;
    /** Of those: encoded by this run. */
    encoded: number;
    /** Of those: an APFS clone of the WebP of an identical frame (a copy of the meeting), so both share one file. */
    cloned: number;
    /** Of those: a full copy of an identical frame's WebP, on a volume that cannot clone; it takes its own space. */
    copied: number;
    /** Of those: encoded by a run that ended before it renamed the rows; this run finished them. */
    finished: number;
    /**
     * Of those: a frame of a small change that took the picture of the last kept frame of its display (a clone, or a
     * copy on a volume that cannot clone).
     */
    dropped: number;
    /** Of those: over the ceiling even at the lowest quality. */
    over: number;
    failed: { file: string; error: string }[];
    bytesBefore: number;
    bytesAfter: number;
    /** Rows of frames.jsonl, ocr.jsonl and recording.json that now name the WebP. */
    rows: number;
}

/** The WebP of an identical source made earlier in the same run, by the source's sha256. */
export type FrameTwins = Map<string, { path: string; over: boolean }>;

function stemOf(name: string): string {
    return name.replace(SOURCE_FRAME_FILE, "");
}

function sizeOf(path: string): number {
    try {
        return statSync(path).size;
    } catch (err) {
        log.debug({ err, path }, "a frame went away while it was sized");
        return 0;
    }
}

/**
 * What the pass would do with a meeting: its JPEG and PNG frames, or why it waits. A meeting is ready once its
 * recorder stopped, no OCR worker holds it, every kept frame has its OCR row and no failed read has a try left (the
 * text is read from the recorder's own picture, never from the smaller one), and its capture is `afterMinutes` old
 * (absent: no wait).
 */
export function planFrameCompression({
    store,
    meetingId,
    afterMinutes,
    now = Date.now(),
}: {
    store: MeetingStore;
    meetingId: string;
    afterMinutes?: number;
    now?: number;
}): FrameCompressPlan {
    const folder = store.folder(meetingId);
    const framesDir = join(folder, FRAMES);
    const frames = existsSync(framesDir)
        ? readdirSync(framesDir)
              .filter((name) => SOURCE_FRAME_FILE.test(name))
              .sort()
        : [];
    const plan: FrameCompressPlan = {
        meetingId,
        frames,
        bytes: frames.reduce((sum, name) => sum + sizeOf(join(framesDir, name)), 0),
    };

    if (frames.length === 0) {
        return { ...plan, skip: "no-frames" };
    }

    const recorder = readRecorderState(store);
    if (recorder.running && recorder.state?.meetingId === meetingId) {
        return { ...plan, skip: "recording" };
    }

    if (inspectPidFile(join(folder, OCR_PID_FILE)).status === "live") {
        return { ...plan, skip: "ocr-running" };
    }

    if (ocrBacklog(folder).length > 0 || failedOcrRowsDue(join(folder, OCR_FILE), OCR_MAX_ATTEMPTS) > 0) {
        return { ...plan, skip: "ocr-pending" };
    }

    if (afterMinutes !== undefined) {
        const newest = [framesDir, join(folder, FRAME_INDEX_FILE), join(folder, OCR_FILE)]
            .filter((path) => existsSync(path))
            .reduce((latest, path) => Math.max(latest, statSync(path).mtimeMs), 0);

        if (now - newest < afterMinutes * 60_000) {
            return { ...plan, skip: "recent" };
        }
    }

    return plan;
}

/** Every line of a file with its line end, as bytes. A line is valid only until the next one is asked for. */
function* fileLines(path: string): Generator<Buffer> {
    const fd = openSync(path, "r");

    try {
        const chunk = Buffer.allocUnsafe(4 * 1024 * 1024);
        let carry: Buffer = Buffer.alloc(0);

        for (;;) {
            const read = readSync(fd, chunk, 0, chunk.length, null);

            if (read === 0) {
                break;
            }

            const data = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, read)]) : chunk.subarray(0, read);
            let start = 0;

            for (let end = data.indexOf(0x0a, start); end !== -1; end = data.indexOf(0x0a, start)) {
                yield data.subarray(start, end + 1);
                start = end + 1;
            }

            carry = Buffer.from(data.subarray(start));
        }

        if (carry.length > 0) {
            yield carry;
        }
    } finally {
        closeSync(fd);
    }
}

/** A row file got a new line (a recorder that started again) while its rows were renamed: nothing was written. */
class RowFileChanged extends Error {}

/**
 * Points the rows of one file at the WebP of every frame in `stems`, and returns how many rows changed. The file is
 * replaced in one step and keeps its times: capture retention dates a meeting by them.
 */
async function renameRows(path: string, stems: ReadonlySet<string>): Promise<number> {
    const before = statSync(path);
    let renamed = 0;
    const rewrite = (line: Buffer): Buffer => {
        if (!line.includes("frames/")) {
            return line;
        }

        const text = line.toString("utf8");
        const next = text.replace(ROW_FRAME, (whole: string, lead: string, stem: string) => {
            if (!stems.has(stem)) {
                return whole;
            }

            renamed++;
            return `${lead}${stem}${WEBP}"`;
        });
        return next === text ? line : Buffer.from(next, "utf8");
    };

    for (const line of fileLines(path)) {
        rewrite(line);
    }

    if (renamed === 0) {
        return 0;
    }

    renamed = 0;
    await atomicWriteFileStreamed(
        path,
        (write) => {
            for (const line of fileLines(path)) {
                write(rewrite(line));
            }

            const after = statSync(path);
            if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
                throw new RowFileChanged(`${path} changed while its rows were renamed`);
            }
        },
        { mode: before.mode & 0o777 }
    );
    utimesSync(path, before.atime, before.mtime);
    return renamed;
}

/**
 * One frame's WebP beside it, under its final name only once it is whole: the picture's own size in pixels, written
 * as a dot file first. The same picture in a copy of the meeting takes an APFS clone of the first WebP, so the copies
 * go on sharing one file as their JPEGs did.
 */
async function webpOf({
    framesDir,
    name,
    settings,
    twins,
    run,
    signal,
}: {
    framesDir: string;
    name: string;
    settings: FrameCompressionSettings;
    twins: FrameTwins;
    run: WebpRunner;
    signal?: AbortSignal;
}): Promise<{ kind: "encoded" | "cloned" | "copied" | "finished"; over: boolean }> {
    const source = join(framesDir, name);
    const target = join(framesDir, `${stemOf(name)}${WEBP}`);
    const bytes = readFileSync(source);
    const size = checkImageDimensions({ data: bytes, maxPixels: Number.MAX_SAFE_INTEGER });

    if (existsSync(target)) {
        if (!isWebpOfSize(readFileSync(target), size)) {
            throw new Error(`${target} is there and is no WebP of ${size.width} x ${size.height}`);
        }

        return { kind: "finished", over: false };
    }

    const part = join(framesDir, `.${stemOf(name)}${WEBP}.part`);
    const key = createHash("sha256").update(bytes).digest("hex");
    const twin = twins.get(key);
    let made: { kind: "encoded" | "cloned" | "copied"; over: boolean };

    if (twin && existsSync(twin.path)) {
        const placed = cloneOrCopy({ source: twin.path, destination: part, mode: CAPTURE_FILE_MODE, mayCopy: true });
        made = { kind: placed === "copied" ? "copied" : "cloned", over: twin.over };
    } else {
        const encoded = await encodeWebp({
            source,
            quality: settings.quality,
            maxBytes: settings.maxKb * 1000,
            run,
            ...(signal ? { signal } : {}),
        });

        if (!isWebpOfSize(encoded.data, size)) {
            throw new Error(`cwebp gave no WebP of ${size.width} x ${size.height}`);
        }

        writeFileSync(part, encoded.data, { mode: CAPTURE_FILE_MODE, flag: "wx" });
        made = { kind: "encoded", over: encoded.over };
    }

    const stat = statSync(source);
    utimesSync(part, stat.atime, stat.mtime);
    renameSync(part, target);
    twins.set(key, { path: target, over: made.over });
    return made;
}

/**
 * The frames that take the picture of an earlier frame instead of their own, by stem, each with that frame's stem.
 * Per display and in time order, a frame the recorder kept for a plain change ("change") takes the picture of the last
 * frame that keeps its own while the change percents since that frame add up to under `percent`. The recorder
 * measures each percent against the frame before it, so their sum is never under the real change against the kept
 * frame: 0, 2, 5, 7, 10 keeps the 0 and the 10. A frame with no OCR text keeps its own picture: it is all there is
 * of it.
 */
export function siblingFrames({
    folder,
    percent,
    withText,
}: {
    folder: string;
    percent: number;
    withText: ReadonlySet<string>;
}): Map<string, string> {
    const taking = new Map<string, string>();
    const last = new Map<number, { stem: string; sum: number }>();
    const rows = [...readIndexRows(folder)].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

    for (const row of rows) {
        const stem = row.file.replace(/^frames\//, "").replace(FRAME_NAME, "");
        const kept = last.get(row.displayId);
        const sum = (kept?.sum ?? 0) + row.changePercent;

        if (kept && row.reason === "change" && row.changePercent > 0 && sum < percent && withText.has(row.file)) {
            taking.set(stem, kept.stem);
            last.set(row.displayId, { stem: kept.stem, sum });
            continue;
        }

        last.set(row.displayId, { stem, sum: 0 });
    }

    return taking;
}

/** The meeting's frames in the order they were taken (the index), then the ones the index does not name, by name. */
function framesInTimeOrder(folder: string, frames: readonly string[]): string[] {
    const at = new Map(readIndexRows(folder).map((row) => [row.file.replace(/^frames\//, ""), Date.parse(row.at)]));
    return [...frames].sort((a, b) => (at.get(a) ?? Infinity) - (at.get(b) ?? Infinity) || a.localeCompare(b));
}

/**
 * A frame of a small change takes the WebP of the last kept frame of its display as an APFS clone: the same blocks,
 * no new bytes, under the frame's own name, so its rows, its OCR text and the timeline stay as they were. A volume that
 * cannot clone gets a copy (`shares` false). Undefined when that WebP is not there or not of the frame's size: the
 * frame then gets its own encode.
 */
function takeSibling({
    framesDir,
    name,
    keeper,
}: {
    framesDir: string;
    name: string;
    keeper: string;
}): { kind: "dropped" | "finished"; shares: boolean } | undefined {
    const source = join(framesDir, name);
    const target = join(framesDir, `${stemOf(name)}${WEBP}`);
    const size = checkImageDimensions({ data: readFileSync(source), maxPixels: Number.MAX_SAFE_INTEGER });

    if (existsSync(target)) {
        if (!isWebpOfSize(readFileSync(target), size)) {
            throw new Error(`${target} is there and is no WebP of ${size.width} x ${size.height}`);
        }

        return { kind: "finished", shares: false };
    }

    const picture = join(framesDir, `${keeper}${WEBP}`);
    if (!existsSync(picture) || !isWebpOfSize(readFileSync(picture), size)) {
        return undefined;
    }

    const part = join(framesDir, `.${stemOf(name)}${WEBP}.part`);
    const placed = cloneOrCopy({ source: picture, destination: part, mode: CAPTURE_FILE_MODE, mayCopy: true });
    const stat = statSync(source);
    utimesSync(part, stat.atime, stat.mtime);
    renameSync(part, target);
    return { kind: "dropped", shares: placed === "cloned" };
}

/** Points the rows of one batch at its WebPs, then removes the batch's originals. */
async function settleBatch({
    folder,
    framesDir,
    ready,
    shared,
    result,
}: {
    folder: string;
    framesDir: string;
    ready: readonly string[];
    shared: ReadonlySet<string>;
    result: FrameCompressResult;
}): Promise<void> {
    if (ready.length === 0) {
        return;
    }

    const stems = new Set(ready.map(stemOf));

    for (const file of ROW_FILES) {
        const path = join(folder, file);

        if (existsSync(path)) {
            result.rows += await renameRows(path, stems);
        }
    }

    for (const name of ready) {
        const source = join(framesDir, name);
        result.bytesBefore += sizeOf(source);
        // A frame that took its sibling's picture shares that file's blocks: it adds nothing on disk.
        result.bytesAfter += shared.has(name) ? 0 : sizeOf(join(framesDir, `${stemOf(name)}${WEBP}`));
        unlinkSync(source);
        result.frames++;
    }
}

export interface CompressMeetingOptions {
    store: MeetingStore;
    meetingId: string;
    settings: FrameCompressionSettings;
    /** Also a meeting whose capture is younger than `settings.afterMinutes`. */
    ignoreAge?: boolean;
    jobs?: number;
    twins?: FrameTwins;
    /** The cwebp run; a test passes its own. */
    run?: WebpRunner;
    signal?: AbortSignal;
    onFrame?: (done: number, total: number) => void;
    now?: number;
    /** Frames per batch (`FRAME_BATCH`). */
    batchSize?: number;
}

/**
 * Encodes a meeting's JPEG and PNG frames as WebP aiming at `settings.maxKb`, each at its own size in pixels, and
 * removes the originals, one batch of `FRAME_BATCH` frames after another in time order. A frame of a small change
 * takes the last kept frame's WebP instead (`siblingFrames`). In this order, so every row names a file that exists at
 * each moment, and a run that dies is finished by the next one: every WebP of a batch is written whole beside its
 * original, then the rows of `frames.jsonl`, `ocr.jsonl` and `recording.json` are pointed at the WebPs, then the
 * batch's originals go. An original is removed like
 * a file `tools compress` replaced, not through the trash: its picture stays, and the OCR text was read before.
 * The pass holds the meeting's `ocr.pid`, so no OCR worker reads a frame that is being replaced.
 */
export async function compressMeetingFrames(options: CompressMeetingOptions): Promise<FrameCompressResult> {
    const { store, meetingId, settings } = options;
    const plan = planFrameCompression({
        store,
        meetingId,
        ...(options.ignoreAge ? {} : { afterMinutes: settings.afterMinutes }),
        ...(options.now !== undefined ? { now: options.now } : {}),
    });
    const result: FrameCompressResult = {
        meetingId,
        frames: 0,
        encoded: 0,
        cloned: 0,
        copied: 0,
        finished: 0,
        dropped: 0,
        over: 0,
        failed: [],
        bytesBefore: 0,
        bytesAfter: 0,
        rows: 0,
    };

    if (plan.skip) {
        return { ...result, skip: plan.skip };
    }

    const folder = store.folder(meetingId);
    const framesDir = join(folder, FRAMES);
    const ocrPid = join(folder, OCR_PID_FILE);
    const claim = await claimPidFile(ocrPid, {
        reclaimable: (state) => state.status === "dead" || state.status === "foreign",
    });

    if (claim.status !== "claimed") {
        return { ...result, skip: "ocr-running" };
    }

    let folderTimes: Stats | undefined;

    try {
        folderTimes = statSync(framesDir);

        for (const name of readdirSync(framesDir).filter((entry) => PART.test(entry))) {
            unlinkSync(join(framesDir, name));
        }

        const twins = options.twins ?? new Map();
        const run = options.run ?? cwebpRunner(frameCwebpOptions(settings));
        const siblings =
            settings.siblingPercent > 0
                ? siblingFrames({
                      folder,
                      percent: settings.siblingPercent,
                      withText: ocrTextFiles(join(folder, OCR_FILE)),
                  })
                : new Map<string, string>();
        const order = framesInTimeOrder(folder, plan.frames);
        const batchSize = options.batchSize ?? FRAME_BATCH;
        const shared = new Set<string>();
        let seen = 0;
        const limit = pLimit(options.jobs ?? FRAME_COMPRESS_JOBS);
        const progress = (): void => {
            seen++;
            options.onFrame?.(seen, plan.frames.length);
        };
        const failed = (name: string, err: unknown): void => {
            log.warn({ err, meeting: meetingId, frame: name }, "a frame was not encoded; it stays as it is");
            result.failed.push({ file: name, error: errorText(err) });
        };
        const encodeOne = async (name: string, ready: string[]): Promise<void> => {
            if (!options.signal?.aborted) {
                try {
                    const made = await webpOf({
                        framesDir,
                        name,
                        settings,
                        twins,
                        run,
                        ...(options.signal ? { signal: options.signal } : {}),
                    });
                    result[made.kind]++;
                    result.over += made.over ? 1 : 0;
                    ready.push(name);
                } catch (err) {
                    failed(name, err);
                }
            }

            progress();
        };

        for (let start = 0; start < order.length && !options.signal?.aborted; start += batchSize) {
            const batch = order.slice(start, start + batchSize);
            const ready: string[] = [];
            const taking = batch.flatMap((name) => {
                const keeper = siblings.get(stemOf(name));
                return keeper ? [{ name, keeper }] : [];
            });
            const own = batch.filter((name) => !siblings.has(stemOf(name)));
            await Promise.all(own.map((name) => limit(() => encodeOne(name, ready))));

            for (const { name, keeper } of taking) {
                if (options.signal?.aborted) {
                    break;
                }

                let taken: ReturnType<typeof takeSibling>;

                try {
                    taken = takeSibling({ framesDir, name, keeper });
                } catch (err) {
                    failed(name, err);
                    progress();
                    continue;
                }

                if (!taken) {
                    await encodeOne(name, ready);
                    continue;
                }

                result[taken.kind]++;
                ready.push(name);
                progress();

                if (taken.shares) {
                    shared.add(name);
                }
            }

            if (options.signal?.aborted) {
                log.info(
                    { meeting: meetingId, made: ready.length },
                    "the pass was stopped: the WebPs of this batch stay beside their originals for the next pass"
                );
                return result;
            }

            await settleBatch({ folder, framesDir, ready, shared, result });
        }
    } catch (err) {
        if (!(err instanceof RowFileChanged)) {
            throw err;
        }

        log.warn({ err, meeting: meetingId }, "the rows changed during the pass; the originals stay for the next one");
        result.failed.push({ file: FRAME_INDEX_FILE, error: errorText(err) });
    } finally {
        try {
            if (folderTimes) {
                utimesSync(framesDir, folderTimes.atime, folderTimes.mtime);
            }
        } finally {
            clearPidFile(ocrPid);
        }
    }

    log.info({ ...result, failed: result.failed.length }, "a meeting's frames encoded as WebP");
    return result;
}

export interface CompressFramesOptions {
    store: MeetingStore;
    settings: FrameCompressionSettings;
    /** The meetings to encode; absent: every meeting of the store. */
    meetings?: string[];
    /** Only meetings whose capture is `settings.afterMinutes` old (the watcher's pass). */
    due?: boolean;
    /** Plan only: nothing is written. */
    dryRun?: boolean;
    jobs?: number;
    /** Run cwebp in background priority (`taskpolicy -b`), for a pass nobody waits for. */
    background?: boolean;
    run?: WebpRunner;
    signal?: AbortSignal;
    onMeeting?: (result: FrameCompressResult) => void;
    onFrame?: (meetingId: string, done: number, total: number) => void;
}

/** A plan as the pass over a store reports it: how many frames, not their names (a store holds tens of thousands). */
export type FrameCompressPlanSummary = Omit<FrameCompressPlan, "frames"> & { frames: number };

export interface CompressFramesResult {
    /** Another pass holds the store; nothing was done. */
    busy?: number;
    dryRun: boolean;
    meetings: FrameCompressResult[];
    /** With `dryRun`: what a real run would encode. */
    plans: FrameCompressPlanSummary[];
}

function meetingFolders(store: MeetingStore): string[] {
    return existsSync(store.root)
        ? readdirSync(store.root, { withFileTypes: true })
              .filter((entry) => entry.isDirectory() && existsSync(join(store.root, entry.name, FRAMES)))
              .map((entry) => entry.name)
              .sort()
        : [];
}

/**
 * The pass over a store: one meeting after another, one pass at a time (`frames-compress.pid`). Identical frames of
 * copied meetings share their WebP within one pass, so run the copies in the same pass as their original.
 */
export async function compressFrames(options: CompressFramesOptions): Promise<CompressFramesResult> {
    const { store, settings } = options;
    const ids = options.meetings ?? meetingFolders(store);
    const plans = ids.map((meetingId) =>
        planFrameCompression({ store, meetingId, ...(options.due ? { afterMinutes: settings.afterMinutes } : {}) })
    );

    if (options.dryRun) {
        return { dryRun: true, meetings: [], plans: plans.map((plan) => ({ ...plan, frames: plan.frames.length })) };
    }

    const pidPath = join(store.root, FRAME_COMPRESS_PID_FILE);
    const claim = await claimPidFile(pidPath, {
        reclaimable: (state) => state.status === "dead" || state.status === "foreign",
    });

    if (claim.status !== "claimed") {
        const holder = claim.status === "held" && "pid" in claim.state ? claim.state.pid : 0;
        log.info({ holder }, "another frame pass holds the store");
        return { busy: holder, dryRun: false, meetings: [], plans: [] };
    }

    const twins: FrameTwins = new Map();
    const run = options.run ?? cwebpRunner(frameCwebpOptions(settings, options.background));
    const meetings: FrameCompressResult[] = [];

    try {
        for (const plan of plans) {
            if (options.signal?.aborted) {
                break;
            }

            const result = plan.skip
                ? { ...emptyResult(plan.meetingId), skip: plan.skip }
                : await compressMeetingFrames({
                      store,
                      meetingId: plan.meetingId,
                      settings,
                      ignoreAge: !options.due,
                      twins,
                      run,
                      ...(options.jobs !== undefined ? { jobs: options.jobs } : {}),
                      ...(options.signal ? { signal: options.signal } : {}),
                      onFrame: (done, total) => options.onFrame?.(plan.meetingId, done, total),
                  });
            meetings.push(result);
            options.onMeeting?.(result);
        }
    } finally {
        clearPidFile(pidPath);
    }

    return { dryRun: false, meetings, plans: [] };
}

function emptyResult(meetingId: string): FrameCompressResult {
    return {
        meetingId,
        frames: 0,
        encoded: 0,
        cloned: 0,
        copied: 0,
        finished: 0,
        dropped: 0,
        over: 0,
        failed: [],
        bytesBefore: 0,
        bytesAfter: 0,
        rows: 0,
    };
}

let lastDueCheck = 0;

/**
 * The watcher's look, at most every 10 minutes: when `capture.frameCompression` is on, cwebp is installed, the Mac
 * is on wall power and a meeting is ready, it starts one detached pass (`tools meetings frames compress --due`) in
 * background priority. Returns the meetings that pass will take, or undefined when it did not look.
 */
export async function startDueFrameCompression(
    store: MeetingStore,
    options: {
        now?: number;
        start?: () => void;
        installed?: () => boolean;
        readPower?: () => Promise<PowerState | null>;
    } = {}
): Promise<string[] | undefined> {
    const now = options.now ?? Date.now();

    if (now - lastDueCheck < DUE_CHECK_MS) {
        return undefined;
    }

    lastDueCheck = now;
    const settings = (await new MeetingsConfigStore().read()).global.capture.frameCompression;

    if (!settings.enabled || inspectPidFile(join(store.root, FRAME_COMPRESS_PID_FILE)).status === "live") {
        return undefined;
    }

    const due = meetingFolders(store).filter(
        (meetingId) => !planFrameCompression({ store, meetingId, afterMinutes: settings.afterMinutes, now }).skip
    );

    if (due.length === 0) {
        return [];
    }

    if (!(options.installed ?? cwebpInstalled)()) {
        log.warn(
            { meetings: due.length },
            "frames wait to be encoded as WebP: cwebp is not installed (brew install webp)"
        );
        return [];
    }

    // Only a reading that says wall power starts the pass: a failed read may be a Mac on battery.
    const power = await (options.readPower ?? readPowerState)();
    if (power?.source !== "ac") {
        log.debug({ meetings: due.length, power }, "frames wait to be encoded as WebP: not on wall power");
        return [];
    }

    (options.start ?? (() => spawnToolDetached(["meetings", "frames", "compress", "--due", "--background"])))();
    log.info({ meetings: due }, "a frame pass started in the background");
    return due;
}

/** For a test: the next look runs at once. */
export function resetDueFrameCheck(): void {
    lastDueCheck = 0;
}
