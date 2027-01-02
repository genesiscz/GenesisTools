import { dirname } from "node:path";
import { defineApi, defineMethod, type RpcHandlers, toRpcTable } from "@genesiscz/utils/api-descriptor";
import type { ProgressListener } from "@genesiscz/utils/progress";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { prepareVideoEvidence } from "@genesiscz/utils/video/evidence";
import { videoFacts } from "@genesiscz/utils/video/look";
import { VIDEO_SAMPLING, type VideoProgress } from "@genesiscz/utils/video/types";
import { z } from "zod";
import { MEASURE_METHODS, measureHandlers } from "../measure/api";

const path = z.string().min(1).describe("a local video file");

const planSchema = z.object({
    fps: z.number(),
    framesPerImage: z.number(),
    sheets: z.number(),
    everySec: z.number(),
});

const factsSchema = z.object({
    path: z.string(),
    bytes: z.number(),
    durationSec: z.number(),
    width: z.number(),
    height: z.number(),
    fps: z.number().nullable(),
    codec: z.string(),
    hasSound: z.boolean(),
    plan: planSchema,
});

export const facts = defineMethod({
    name: "facts",
    params: z.object({ path }),
    result: factsSchema,
    effect: "read",
    doc: "Tell what a local video is before you look at it: length, size, frame rate, codec, whether it has sound, and a plan (fps, framesPerImage) that shows the whole of it in at most 8 sheets.",
});

const sheetsParams = z.object({
    path,
    fps: z
        .number()
        .min(VIDEO_SAMPLING.minFps)
        .max(VIDEO_SAMPLING.maxFps)
        .optional()
        .describe("frames per second; 0.1 is one frame each 10 seconds (default: the plan of video.facts)"),
    framesPerImage: z
        .number()
        .int()
        .min(1)
        .max(VIDEO_SAMPLING.maxFramesPerImage)
        .optional()
        .describe("frames in one picture (default: as many as stay readable at this width)"),
    start: z.number().min(0).optional().describe("start at this second"),
    end: z.number().positive().optional().describe("stop before this second"),
    difference: z
        .number()
        .min(0)
        .max(100)
        .optional()
        .describe("leave out a frame that differs from the last kept one by less than this percent of its pixels"),
    dir: z.string().optional().describe("the folder for the pictures (default ~/.genesis-tools/video/evidence)"),
});

export const sheets = defineMethod({
    name: "sheets",
    params: sheetsParams,
    result: z.object({
        sheets: z.array(z.object({ path: z.string(), fromSec: z.number(), toSec: z.number(), frames: z.number() })),
        frames: z.number(),
        leftOut: z.number(),
        everySec: z.number(),
        framesDir: z.string(),
        manifest: z.string(),
    }),
    effect: "reversible",
    doc: "Cut a local video into contact sheets: PNG pictures with many frames, each labelled with its time. Without settings the whole video fits in at most 8 sheets. Open the pictures, then ask again for a range (start, end) at a higher fps to see a moment in detail. framesDir holds every frame at full size.",
});

/** The one way for an agent to look at a video: facts first, then pictures. MCP `video_*`, REPL `video`, `tools video sheets`. */
export const videoApi = defineApi({
    id: "video",
    global: "video",
    title: "Video",
    summary:
        "Look at a local video: its facts, and contact sheets of the whole of it or of one moment. Measure what happens in it (readout_*).",
    methods: [facts, sheets, ...MEASURE_METHODS],
});

export type SheetsResult = z.infer<typeof sheets.result>;

export interface VideoCallContext {
    signal?: AbortSignal;
    progress?: ProgressListener;
}

/** The steps of a preparation in words. */
export const VIDEO_STEPS: Record<VideoProgress["phase"], string> = {
    hashing: "checking the file",
    probing: "reading the video",
    extracting: "cutting frames",
    comparing: "comparing frames",
    composing: "drawing the sheets",
    ready: "done",
};

const toUs = (seconds: number | undefined) => (seconds === undefined ? undefined : Math.round(seconds * 1_000_000));

const handlers: RpcHandlers<typeof videoApi, VideoCallContext> = {
    ...measureHandlers,

    facts: ({ path: input }, { signal }) => videoFacts({ input, signal }),

    sheets: async (params, { signal, progress }): Promise<SheetsResult> => {
        const { plan } = await videoFacts({ input: params.path, signal });
        const fps = params.fps ?? plan.fps;
        const manifest = await prepareVideoEvidence({
            input: params.path,
            outputRoot: params.dir ?? toolDataDir("video", "evidence"),
            settings: {
                fps,
                framesPerImage: params.framesPerImage ?? plan.framesPerImage,
                minimumDifferencePct: params.difference ?? 0,
                startUs: toUs(params.start),
                endUs: toUs(params.end),
            },
            signal,
            progress: ({ phase, completed, total }) =>
                progress?.({ message: VIDEO_STEPS[phase], done: completed, total }),
        });
        return {
            sheets: manifest.sheets.map((sheet) => ({
                path: sheet.path,
                fromSec: sheet.firstUs / 1_000_000,
                toSec: sheet.lastUs / 1_000_000,
                frames: sheet.frameIds.length,
            })),
            frames: manifest.counts.kept,
            leftOut: manifest.counts.skipped,
            everySec: 1 / fps,
            framesDir: dirname(manifest.frames[0]?.path ?? manifest.manifestPath),
            manifest: manifest.manifestPath,
        };
    },
};

/** Calls a method by name with parameters that are checked against its schema. */
export const videoCalls = toRpcTable<typeof videoApi, VideoCallContext>(videoApi, handlers);
