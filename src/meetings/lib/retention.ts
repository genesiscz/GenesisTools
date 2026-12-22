import { existsSync, readdirSync, readFileSync, type Stats, statSync } from "node:fs";
import { basename, join } from "node:path";
import { PROXY_FILE } from "@app/recorder/lib/proxy";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { MeetingStore } from "@genesiscz/utils/meetings/record";
import { RECORDED_SOUND_PATHS } from "@genesiscz/utils/meetings/source-audio-paths";
import { transcriptCachePath } from "@genesiscz/utils/recording-editor/project";
import {
    defaultRuleContext,
    graceMinutesFor,
    kickDrainer,
    loadRmConfig,
    moveToTrash,
    planRemoval,
    type RmPlanItem,
    rmCallerFromRuntime,
} from "@genesiscz/utils/rm";
import { RECORDING_MANIFEST } from "@genesiscz/utils/screen-recorder/library";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { frameFiles, OCR_FILE, ocrTextFiles } from "./frame-index";
import { CALL_SHAPE_FILE } from "./own-recording/call-shape";

const { log } = logger.scoped("meetings-retention");

const DAY_MS = 86_400_000;
/** What dates a meeting's capture: its pictures, the frame list and the screen text. */
const CAPTURE_PATHS = ["frames", "frames.jsonl", "ocr.jsonl"] as const;
/**
 * What `capture.retentionDays` removes of them: the pictures. The frame list and the screen text are small and are
 * what a search reads, so they stay with the record and its items.
 */
const PICTURE_PATHS = ["frames"] as const;
/**
 * The recorded sound: kept for ever, unless `capture.audioRetentionDays` is set (`audioDays`); then it goes that many
 * days after its own newest file. The source's own recording (`source-audio/`) is never a capture.
 */
const SOUND_PATHS = RECORDED_SOUND_PATHS;
/**
 * Made from the capture when the meeting opens in the editor: the frame list, the proxy movie (the same screen, with
 * the meeting audio) and its caption cache. They go with the capture; opening the editor rewrites them, so their
 * time dates a meeting only when its capture is already gone. The masked trees of the call window go the same way: they
 * are for the repair of a parser, and the check of the marks stays without them.
 */
const DERIVED_PATHS = [
    RECORDING_MANIFEST,
    PROXY_FILE,
    basename(transcriptCachePath(PROXY_FILE)),
    CALL_SHAPE_FILE,
] as const;
/** When the last pass ran, beside the meeting folders. */
export const RETENTION_STAMP_FILE = "retention-last.json";

export interface PrunePlan {
    meetingId: string;
    /**
     * The newest frame, OCR line or sound track of the meeting (its newest editor file when only those are left), as
     * an mtime.
     */
    lastCaptureAt: string;
    paths: string[];
}

export interface PruneResult {
    plans: PrunePlan[];
    /** The trash batch the paths went into, or null when nothing moved. */
    batch: string | null;
    /** The planned paths still on disk after the pass: something about them needs a look, such as git tracking them. */
    left: string[];
}

/** Moves paths into the GenesisTools trash (`tools rm restore <batch>` brings them back). Returns the batch id. */
export type TrashPaths = (paths: string[]) => string | null;

/** Capture folders whose files are written in place, so the folder's own mtime does not move with them. */
const IN_PLACE_FOLDERS = new Set(["audio"]);

/** True for the errors of a path that is no longer there; any other read error is not evidence of age. */
function wentAway(err: unknown): boolean {
    return err instanceof Error && "code" in err && (err.code === "ENOENT" || err.code === "ENOTDIR");
}

/**
 * A path's stat, or null when it went away during the pass (a recorder or another prune removed it). Any other error
 * (a denied or failed read) is thrown, so the pass stops instead of pruning a meeting on incomplete evidence.
 */
function statOrNull(path: string): Stats | null {
    try {
        return statSync(path);
    } catch (err) {
        if (!wentAway(err)) {
            throw err;
        }

        log.debug({ err, path }, "a capture path went away during the retention pass");
        return null;
    }
}

/** A folder's entries, or none when it went away during the pass; any other error is thrown, as in `statOrNull`. */
function namesOrEmpty(path: string): string[] {
    try {
        return readdirSync(path);
    } catch (err) {
        if (!wentAway(err)) {
            throw err;
        }

        log.debug({ err, path }, "a capture folder went away during the retention pass");
        return [];
    }
}

/**
 * The newest change among a meeting's capture paths. Adding or removing a frame moves the `frames/` folder's own
 * mtime, so its thousands of files are not read; audio tracks are written in place, so `audio/` is read file by file.
 */
function newestMtime(paths: string[]): number {
    let newest = 0;
    for (const path of paths) {
        const stat = statOrNull(path);

        if (!stat) {
            continue;
        }

        newest = Math.max(newest, stat.mtimeMs);

        if (stat.isDirectory() && IN_PLACE_FOLDERS.has(basename(path))) {
            for (const name of namesOrEmpty(path)) {
                newest = Math.max(newest, statOrNull(join(path, name))?.mtimeMs ?? 0);
            }
        }
    }
    return newest;
}

/** How long each part of a meeting's capture is kept. */
export interface RetentionDays {
    /** The pictures (`frames/`) and the editor files made from them (`capture.retentionDays`). */
    days: number;
    /** The recorded sound (`capture.audioRetentionDays`); unset keeps it for ever. */
    audioDays?: number;
}

/**
 * The meetings whose pictures are older than `days`: their newest capture file (a frame, the frame list or the screen
 * text) changed before the cut-off. Each plan takes the pictures and the editor files made from them, never the frame
 * list or the screen text, and the recorded sound when `audioDays` is set and its newest file is older than that.
 * `skip` is the meeting a recorder is recording now.
 */
export function capturesToPrune(
    store: MeetingStore,
    options: RetentionDays & { now: number; skip?: string }
): PrunePlan[] {
    if (!existsSync(store.root)) {
        return [];
    }

    const cutoff = options.now - options.days * DAY_MS;
    const soundCutoff = options.audioDays === undefined ? undefined : options.now - options.audioDays * DAY_MS;
    const plans: PrunePlan[] = [];

    for (const entry of readdirSync(store.root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === options.skip) {
            continue;
        }

        const folder = store.folder(entry.name);
        const captured = CAPTURE_PATHS.map((name) => join(folder, name)).filter((path) => existsSync(path));
        const pictures = PICTURE_PATHS.map((name) => join(folder, name)).filter((path) => existsSync(path));
        const derived = DERIVED_PATHS.map((name) => join(folder, name)).filter((path) => existsSync(path));
        // The frame list and the screen text stay for ever, so they date a meeting only while its pictures are there.
        const dated = pictures.length > 0 ? captured : derived;
        const sound =
            soundCutoff === undefined
                ? []
                : SOUND_PATHS.map((name) => join(folder, name)).filter((path) => existsSync(path));
        const due: Array<{ newest: number; paths: string[] }> = [];

        if (dated.length > 0) {
            const newest = newestMtime(dated);

            if (newest < cutoff) {
                due.push({ newest, paths: [...picturesWithText(folder, pictures), ...derived] });
            }
        }

        if (soundCutoff !== undefined && sound.length > 0) {
            const newest = newestMtime(sound);

            if (newest < soundCutoff) {
                due.push({ newest, paths: sound });
            }
        }

        if (due.length > 0) {
            plans.push({
                meetingId: entry.name,
                lastCaptureAt: new Date(Math.max(...due.map((one) => one.newest))).toISOString(),
                paths: due.flatMap((one) => one.paths),
            });
        }
    }

    return plans;
}

/**
 * The pictures a plan may take: the frames folder when every frame in it has its OCR text, else only the frames that
 * have it. A frame whose read failed or found nothing keeps its picture: it is all there is of it.
 */
function picturesWithText(folder: string, pictures: string[]): string[] {
    const framesDir = join(folder, "frames");

    if (!pictures.includes(framesDir)) {
        return pictures;
    }

    const withText = ocrTextFiles(join(folder, OCR_FILE));
    const frames = frameFiles(namesOrEmpty(framesDir));
    const read = frames.filter((name) => withText.has(`frames/${name}`));

    if (read.length === frames.length) {
        return pictures;
    }

    log.info({ folder, kept: frames.length - read.length }, "frames without OCR text keep their pictures");
    return [...pictures.filter((path) => path !== framesDir), ...read.map((name) => join(framesDir, name))];
}

/**
 * Whether the pass may move a path it planned. For a path in the meetings store no rule of `tools rm` says yes, so each
 * one ends at the last rule, `default`: ask the owner. For these paths the owner answered already, with
 * `capture.retentionDays` and `capture.audioRetentionDays`; without that answer no picture ever went. Every rule that
 * found something (git tracks it, a repository is inside, only an administrator may move it) still keeps the path.
 */
function mayGo({ verdict }: RmPlanItem): boolean {
    return verdict.kind === "allow" || (verdict.kind === "ask" && verdict.rule === "default" && !verdict.stayInPlace);
}

/** The repository's delete helper: the `tools rm` rules and trash, never a plain unlink. */
export const trashWithRm: TrashPaths = (paths) => {
    const config = loadRmConfig();
    const caller = rmCallerFromRuntime();
    const ctx = defaultRuleContext(config, caller, process.cwd());
    const plan = planRemoval(paths, ctx).filter(mayGo);

    if (plan.length === 0) {
        return null;
    }

    const batch = moveToTrash(
        plan.map((item) => ({ target: item.target, rule: "meetings-retention" })),
        { config, caller, graceMinutes: Math.max(...plan.map((item) => graceMinutesFor(item, ctx))) }
    );
    kickDrainer(config);

    return batch?.id ?? null;
};

/**
 * Moves the pictures and editor files of every meeting past `days`, and its sound past `audioDays`, into the trash.
 * `left` names what the trash did not take, and a warning says so: a pass that moves nothing must not read as done.
 */
export function pruneCaptures(
    store: MeetingStore,
    options: RetentionDays & { now?: number; skip?: string; trash?: TrashPaths }
): PruneResult {
    const plans = capturesToPrune(store, {
        days: options.days,
        ...(options.audioDays !== undefined ? { audioDays: options.audioDays } : {}),
        now: options.now ?? Date.now(),
        skip: options.skip,
    });

    if (plans.length === 0) {
        return { plans, batch: null, left: [] };
    }

    const paths = plans.flatMap((plan) => plan.paths);
    const batch = (options.trash ?? trashWithRm)(paths);
    const left = paths.filter((path) => existsSync(path));

    if (batch !== null) {
        log.info(
            { meetings: plans.map((plan) => plan.meetingId), batch, days: options.days, audioDays: options.audioDays },
            "old captures moved to the trash"
        );
    }

    if (left.length > 0) {
        log.warn(
            { left: left.length, sample: left.slice(0, 3), meetings: plans.length, days: options.days },
            `capture retention left paths in place: a ${toolCommand("rm")} rule keeps them (${toolCommand("rm", "-n")} <path> names it)`
        );
    }

    return { plans, batch, left };
}

function lastPassAt(store: MeetingStore): number {
    const path = join(store.root, RETENTION_STAMP_FILE);

    if (!existsSync(path)) {
        return 0;
    }

    const parsed: unknown = SafeJSON.parse(readFileSync(path, "utf8"));
    const at = parsed && typeof parsed === "object" && "at" in parsed ? parsed.at : undefined;

    return typeof at === "string" ? Date.parse(at) || 0 : 0;
}

/** `pruneCaptures` at most once a day: the watcher calls it on every look, and it runs when a day has passed. */
export function pruneCapturesDaily(
    store: MeetingStore,
    options: RetentionDays & { now?: number; skip?: string; trash?: TrashPaths }
): PruneResult | undefined {
    const now = options.now ?? Date.now();

    if (now - lastPassAt(store) < DAY_MS) {
        return undefined;
    }

    const result = pruneCaptures(store, { ...options, now });
    atomicWriteFileSync(
        join(store.root, RETENTION_STAMP_FILE),
        `${SafeJSON.stringify({ at: new Date(now).toISOString(), meetings: result.plans.length, batch: result.batch, left: result.left.length })}\n`
    );

    return result;
}
