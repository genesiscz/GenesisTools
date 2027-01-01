import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { changeJsonFile, readJsonFile, writeJsonFile } from "../json-file";
import { clipDir, clipsDir } from "../paths";
import { inTrueWords, whySchema } from "../reasons";
import { SOURCE_SITES } from "../sites";

/** What happens to the whole recording, then what happens to each clip, in this order. */
export const RECORDING_STEPS = ["resolve", "chat", "find", "choose"] as const;
export const CLIP_STEPS = ["cut", "scan", "propose", "titles", "preview", "cutout"] as const;
export type ClipStep = (typeof CLIP_STEPS)[number];
/** What has to be done before each step. A title is no step that others build on. */
export const STEP_NEEDS: Record<ClipStep, readonly ClipStep[]> = {
    cut: [],
    scan: ["cut"],
    propose: ["cut", "scan"],
    titles: ["cut", "scan", "propose"],
    preview: ["cut", "scan", "propose"],
    cutout: ["cut", "scan"],
};
/** A clip is there to look at without these. */
const OPTIONAL_STEPS: ReadonlySet<ClipStep> = new Set(["titles", "cutout"]);
/** The head on the card is no part of the clip, so its failure is no failure of the clip. */
export const STEPS_THAT_COUNT = CLIP_STEPS.filter((step) => step !== "cutout");
export const PREPARE_STEPS = [...RECORDING_STEPS, "words", ...CLIP_STEPS] as const;
export type PrepareStep = (typeof PREPARE_STEPS)[number];

/** `waiting` was never done or was stopped; `failed` is tried again by the next run; `skipped` says why. */
export const STEP_STATES = ["waiting", "done", "failed", "skipped"] as const;
const stepSchema = z.object({ state: z.enum(STEP_STATES), message: z.string().nullable(), at: z.string().nullable() });
export type StepState = z.infer<typeof stepSchema>;

const count = z.number().int().nonnegative();

const preparedClipSchema = z.object({
    /** The candidate of a recording, or the id of a clip in a folder. */
    momentId: z.string(),
    /** The stream it belongs to: a folder can hold clips of several. */
    stream: z.string(),
    /** Null until the clip was cut once. */
    clipId: z.string().nullable(),
    /** The second of the recording that the clip is about. */
    peakSec: z.number(),
    /** What most viewers cut out, when some made a clip of it. */
    clipped: z.object({ fromSec: z.number(), toSec: z.number() }).nullable().default(null),
    /** Where the story starts and ends that a reader found in the words. The cut only moves to whole sentences. */
    story: z.object({ fromSec: z.number(), toSec: z.number() }).optional(),
    /** So much stands around the peak, because a person chose it. */
    around: z.object({ beforeSec: z.number(), afterSec: z.number() }).optional(),
    /** What viewers call it; null takes the name of the recording. */
    title: z.string().nullable().default(null),
    score: z.number(),
    /** Sentences for the person: which signals named this moment. */
    reasons: z.array(z.string()),
    /** The parts of the score with their numbers. Empty in files before 2026-12-28. */
    why: z.array(whySchema).default([]),
    /** The file it is made from, when a folder of downloaded clips is the source; its first second in the recording. */
    file: z
        .object({
            path: z.string(),
            url: z.string().nullable(),
            atSec: z.number(),
            /** The viewer who made this clip, when the site named him. */
            by: z.string().nullable().optional(),
        })
        .nullable(),
    steps: z.object({
        cut: stepSchema,
        scan: stepSchema,
        propose: stepSchema,
        titles: stepSchema,
        preview: stepSchema,
        // A clip of before 2026-12-28 has none, and nobody waits for it.
        cutout: stepSchema.default({ state: "skipped", message: null, at: null }),
    }),
});
export type PreparedClip = z.infer<typeof preparedClipSchema>;

export const preparedSourceSchema = z.object({
    /** "clip": one clip that is there already, because a person added it. */
    kind: z.enum(["recording", "folder", "clip"]),
    /** The recording's id (its folder below `vods/`), or one made from the folder's path or from the clip. */
    id: z.string().regex(/^[a-z0-9][\w-]*$/),
    /** The recording's address, the folder, or `clip:<id>`. */
    from: z.string(),
    title: z.string(),
    streamer: z.string().nullable(),
    site: z.enum([...SOURCE_SITES, "file"]),
});
export type PreparedSource = z.infer<typeof preparedSourceSchema>;

/** The state of one prepared source: `prepared/<source id>.json`. A stopped run goes on from it. */
export const prepareFileSchema = z.object({
    version: z.literal(1),
    source: preparedSourceSchema,
    /** What the clips were chosen for; the same question again chooses nothing anew. */
    asked: z.object({ count, fromSec: z.number().nullable(), toSec: z.number().nullable() }),
    startedAt: z.string(),
    updatedAt: z.string(),
    /** Why there are fewer clips than asked for. */
    note: z.string().nullable(),
    /** The best first. */
    clips: z.array(preparedClipSchema),
});
export type PrepareFile = z.infer<typeof prepareFileSchema>;

export const DRAFT_STATES = ["draft", "picked", "dropped", "exported"] as const;
export type DraftState = (typeof DRAFT_STATES)[number];

/** What `prepare` knows of one clip it made: `clips/<clip id>/draft.json`. */
const draftFileSchema = z.object({
    version: z.literal(1),
    clipId: z.string(),
    sourceId: z.string(),
    /** What a person said. `exported` is read from the exports folder and never saved here. */
    state: z.enum(["draft", "picked", "dropped"]),
    /** Warnings of the director and what could not be done, as sentences for a person. */
    notes: z.array(z.string()),
    /**
     * The edit and the decisions as the last automatic step left them. Something else on disk is a person's work, and
     * then no run changes the clip any more. Null while an automatic step writes.
     */
    left: z.string().nullable(),
    /** `low` until a person picks the clip: the good quality is loaded for what is really exported. */
    quality: z.enum(["low", "full"]),
    preview: z.string().nullable(),
    poster: z.string().nullable(),
    preparedAt: z.string(),
});
export type DraftFile = z.infer<typeof draftFileSchema>;

/** The words that are missing, as one question for all clips of a recording together. */
export const missingWordsSchema = z.object({
    clips: count,
    soundSec: z.number(),
    /** An estimate of the work on this Mac. */
    workSec: z.number(),
    /** The command that does it without asking. */
    command: z.string(),
});
export type MissingWords = z.infer<typeof missingWordsSchema>;

/** One run as a person follows it; also the payload of the event `prepare`. */
export const prepareRunSchema = z.object({
    id: z.string(),
    /** What was asked for: a streamer's name or slug, a recording's address, or a folder of downloaded clips. */
    source: z.string(),
    /** Null until the source is known; for a recording it is its id. */
    sourceId: z.string().nullable(),
    title: z.string().nullable(),
    streamer: z.string().nullable(),
    /** `stopped` has steps left, and starting it again goes on there. */
    state: z.enum(["running", "finished", "stopped", "failed"]),
    /** What happens now, and to which clip; null between runs. */
    step: z.enum(PREPARE_STEPS).nullable(),
    clipId: z.string().nullable(),
    /** The number of that clip, from 1. */
    clip: z.number().int().positive().nullable(),
    clips: count,
    /** Clips with every step done. */
    ready: count,
    /** Clips with a failed step. */
    failed: count,
    /** One sentence: what happens, why it failed, or why there are fewer clips than asked for. */
    message: z.string().nullable(),
    /** The words of the program about a failure, when the message says less. */
    details: z.string().nullable().default(null),
    words: missingWordsSchema.nullable(),
    updatedAt: z.string(),
});
export type PrepareRun = z.infer<typeof prepareRunSchema>;

/** A prepared clip in the window's list. */
export const draftRowSchema = z.object({
    clipId: z.string(),
    /** The recording's id, or the id of the prepared folder. */
    sourceId: z.string(),
    state: z.enum(DRAFT_STATES),
    rank: z.number().int().positive(),
    /** The written title when there is one, else the recording's. */
    title: z.string(),
    streamer: z.string().nullable(),
    durationSec: z.number(),
    /** Where the clip starts in the recording. */
    fromSec: z.number(),
    score: z.number(),
    reasons: z.array(z.string()),
    notes: z.array(z.string()),
    words: z.boolean(),
    /** Every step ran, so there is something to look at. */
    ready: z.boolean(),
    /** A person changed the edit or decided a proposal; no run touches the clip any more. */
    touched: z.boolean(),
    /** The whole clip as a small 9:16 movie; it may be older than the edit, `clip.preview` answers the fresh one. */
    preview: z.string().nullable(),
    /** One upright picture of the preview, at the moment itself. */
    poster: z.string().nullable(),
    quality: z.enum(["low", "full"]),
    createdAt: z.string(),
});
export type DraftRow = z.infer<typeof draftRowSchema>;

export const newSteps = (): PreparedClip["steps"] => {
    const waiting = (): StepState => ({ state: "waiting", message: null, at: null });
    return {
        cut: waiting(),
        scan: waiting(),
        propose: waiting(),
        titles: waiting(),
        preview: waiting(),
        cutout: waiting(),
    };
};

const preparedDir = () => clipsDir("prepared");
const preparePath = (sourceId: string) => join(preparedDir(), `${sourceId}.json`);
export const prepareLockPath = (sourceId: string) => join(preparedDir(), `${sourceId}.lock`);

export function readPrepareFile(sourceId: string): PrepareFile | undefined {
    const file = readJsonFile(preparePath(sourceId), prepareFileSchema);
    return file?.source.kind === "recording" ? { ...file, clips: file.clips.map(inTrueWords) } : file;
}

/** Every prepared source, the newest first. One unreadable file is named in the log and left out. */
export function listPrepareFiles(): PrepareFile[] {
    if (!existsSync(preparedDir())) {
        return [];
    }

    return readdirSync(preparedDir())
        .filter((name) => name.endsWith(".json"))
        .flatMap((name) => {
            try {
                return readPrepareFile(name.slice(0, -".json".length)) ?? [];
            } catch (error) {
                logger.warn({ error, name }, "[clips] a prepared source does not read");
                return [];
            }
        })
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function savePrepareFile(file: PrepareFile): PrepareFile {
    return writeJsonFile(preparePath(file.source.id), prepareFileSchema, {
        ...file,
        updatedAt: new Date().toISOString(),
    });
}

const draftPath = (clipId: string) => join(clipDir(clipId), "draft.json");

export function readDraft(clipId: string): DraftFile | undefined {
    return readJsonFile(draftPath(clipId), draftFileSchema);
}

export function saveDraft(draft: DraftFile): DraftFile {
    return writeJsonFile(draftPath(draft.clipId), draftFileSchema, draft);
}

/** Changes what is known of a prepared clip, as one step: a person may drop it while a run works on it. */
export function changeDraft(clipId: string, change: (now: DraftFile) => Partial<DraftFile>): DraftFile {
    return changeJsonFile(draftPath(clipId), draftFileSchema, (now) => {
        if (!now) {
            throw new Error(`${clipId} is not a prepared clip`);
        }

        return { ...now, ...change(now) };
    });
}

export const isOpenStep = ({ state }: StepState): boolean => state === "waiting" || state === "failed";

export interface MadeClip {
    file: PrepareFile;
    moment: PreparedClip;
}

/**
 * What the files know about the making of each clip. "Make it ready" makes a clip alone and writes a file of its own, and
 * the one of its recording still says that it was stopped. The steps are the ones of the file in which it is ready, else
 * of the one in which it moved last. Where it comes from and why it was chosen stands only in the file of its recording.
 */
export function madeClips(files: readonly PrepareFile[] = listPrepareFiles()): Map<string, MadeClip> {
    const lastMove = ({ steps }: PreparedClip) =>
        CLIP_STEPS.reduce((last, step) => ((steps[step].at ?? "") > last ? (steps[step].at ?? "") : last), "");
    const rows = files.flatMap((file) => file.clips.map((moment): MadeClip => ({ file, moment })));
    const made = new Map<string, MadeClip>();

    for (const [clipId, own] of Map.groupBy(rows, ({ moment }) => moment.clipId)) {
        const newest = own.toSorted(
            (a, b) =>
                Number(isReadyClip(b.moment)) - Number(isReadyClip(a.moment)) ||
                lastMove(b.moment).localeCompare(lastMove(a.moment))
        )[0];
        const { file, moment } = own.find((row) => row.file.source.kind !== "clip") ?? newest;

        if (clipId) {
            made.set(clipId, { file, moment: { ...moment, steps: newest.moment.steps } });
        }
    }

    return made;
}

/** Every step that makes the clip itself ran, so there is something to look at. */
export const isReadyClip = ({ steps }: PreparedClip): boolean =>
    CLIP_STEPS.every((step) => OPTIONAL_STEPS.has(step) || !isOpenStep(steps[step]));
