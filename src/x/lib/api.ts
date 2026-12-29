import { defineApi, defineMethod, type RpcHandlers, toRpcTable } from "@genesiscz/utils/api-descriptor";
import { mapPool } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import type { ProgressListener } from "@genesiscz/utils/progress";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { videoFacts } from "@genesiscz/utils/video/look";
import {
    DEFAULT_REPLIES,
    driverStatuses,
    saveMedia,
    type XFile,
    XReader,
    type XReadOutcome,
    type XSkip,
    XStore,
    xConversationSchema,
    xMediaSchema,
    xSkipSchema,
} from "@genesiscz/utils/x";
import { z } from "zod";
import { askBeforeDeep } from "./deep";
import { X_DRIVER_IDS, X_DRIVERS } from "./drivers";
import { type DriverRow, driverRow, statusSchema } from "./status";

const { log } = logger.scoped("x");
/** Each look at a video starts two processes. */
const PROBES_AT_ONCE = 3;

const refs = z
    .array(z.string().min(1))
    .min(1)
    .max(50)
    .describe("links or ids of X posts (x.com, twitter.com, fxtwitter.com and the like), up to 50");
const account = z
    .boolean()
    .optional()
    .describe("false never uses the drivers that read as the signed-in user (default true)");
const fresh = z.boolean().optional().describe("true reads again instead of using an answer of the last 10 minutes");

const readParams = z.object({
    refs,
    replies: z
        .number()
        .int()
        .min(0)
        .max(800)
        .optional()
        .describe(`how many replies to try for, per post (default ${DEFAULT_REPLIES}); 0 is quickest`),
    account,
    fresh,
    driver: z.enum(X_DRIVER_IDS).optional().describe("ask this driver only"),
    deep: z
        .boolean()
        .optional()
        .describe(
            "true spends extra guest requests on the conversations under the first replies, for when no other driver gives them. It first answers with what that costs and sends nothing; ask the user"
        ),
    confirm: z.boolean().optional().describe("true when the user agreed to the cost that deep named"),
});

const outcomeSchema = z.union([
    z.object({ ref: z.string(), ok: z.literal(true), conversation: xConversationSchema }),
    z.object({ ref: z.string(), ok: z.literal(false), error: z.string(), skipped: z.array(xSkipSchema) }),
]);

export const read = defineMethod({
    name: "read",
    params: readParams,
    result: z.object({ posts: z.array(outcomeSchema) }),
    effect: "read",
    doc: "Read X posts, each with what it answers (parents), its author's thread, the post it quotes, its replies, media links and counts. Several posts are read at once. coverage says whether replies are missing, skipped says which driver did not run and why.",
    mcp: { openWorld: true },
});

const mediaParams = z.object({
    refs,
    dir: z.string().optional().describe("the folder for the files (default ~/.genesis-tools/x/media)"),
    maxHeight: z
        .number()
        .int()
        .min(144)
        .optional()
        .describe("the tallest video to take, e.g. 720 (default: the best there is)"),
    all: z
        .boolean()
        .optional()
        .describe("also the media of parents, thread and replies (default: the post and its quote)"),
    account,
});

const fileSchema = z.object({
    postId: z.string(),
    type: xMediaSchema.shape.type,
    path: z.string(),
    url: z.string(),
    bytes: z.number(),
    width: z.number().nullable(),
    height: z.number().nullable(),
    durationSec: z.number().nullable(),
    via: z.enum(["direct", "yt-dlp", "present"]),
    /** What the video is, and the call that shows it. null for a photo, which can be opened as it is. */
    video: z
        .object({
            fps: z.number().nullable(),
            codec: z.string(),
            hasSound: z.boolean(),
            next: z.object({
                call: z.literal("video.sheets"),
                params: z.object({ path: z.string(), fps: z.number(), framesPerImage: z.number() }),
                sheets: z.number(),
                everySec: z.number(),
            }),
        })
        .nullable(),
});
export type MediaFile = z.infer<typeof fileSchema>;

export const media = defineMethod({
    name: "media",
    params: mediaParams,
    result: z.object({
        dir: z.string(),
        files: z.array(fileSchema),
        failed: z.array(z.object({ ref: z.string(), error: z.string() })),
    }),
    effect: "reversible",
    doc: "Save the videos (mp4) and photos of X posts to disk and return their paths, with the length, size, frame rate and sound of each video and the ready next call that cuts it into pictures you can look at (video.sheets). A file that is already there is not loaded again.",
    mcp: { openWorld: true },
});

export const drivers = defineMethod({
    name: "drivers",
    params: z.object({}),
    result: z.object({ drivers: z.array(statusSchema) }),
    effect: "read",
    doc: "List the ways to read X in the order they are asked: whether each can run now, the command that makes it ready, and what is left of its budget. Changes nothing.",
});

/** The one description of the tool: `tools x`, the MCP tools `x_*` and the REPL's `x` are made from it. */
export const xApi = defineApi({
    id: "x",
    global: "x",
    title: "X",
    summary: "Read X (Twitter) posts with their parents, quotes, replies and media, and save their videos and photos.",
    methods: [read, media, drivers],
    notes: [
        "A post is named by its link or its id; refs takes up to 50 and reads them at once.",
        "To look at a video: x.media({ refs }), then the call in its video.next (load the video toolset too), then show(path) for each sheet.",
    ],
});

export type ReadResult = { posts: XReadOutcome[] };
export type MediaResult = { dir: string; files: MediaFile[]; failed: { ref: string; error: string }[] };
export type DriversResult = { drivers: DriverRow[] };

export interface XCallContext {
    signal?: AbortSignal;
    progress?: ProgressListener;
}

/** Tells what a saved video is, and how the whole of it fits in a few pictures. */
async function lookedAt(file: XFile, signal: AbortSignal | undefined): Promise<MediaFile> {
    if (file.type === "photo") {
        return { ...file, video: null };
    }

    try {
        const { fps, codec, hasSound, plan, width, height, durationSec } = await videoFacts({
            input: file.path,
            signal,
        });
        const params = { path: file.path, fps: plan.fps, framesPerImage: plan.framesPerImage };
        const next = { call: "video.sheets" as const, params, sheets: plan.sheets, everySec: plan.everySec };
        return { ...file, width, height, durationSec, video: { fps, codec, hasSound, next } };
    } catch (error) {
        signal?.throwIfAborted();
        // The file is saved; without ffprobe only its facts are missing.
        log.warn({ error, path: file.path }, "the facts of a saved video could not be read");
        return { ...file, video: null };
    }
}

/** One reader for one call. The browser sessions behind it are shared by all calls of this process. */
async function withReader<T>(signal: AbortSignal | undefined, work: (reader: XReader) => Promise<T>): Promise<T> {
    const store = new XStore();
    const reader = new XReader({ drivers: X_DRIVERS, store, signal });

    try {
        return await work(reader);
    } finally {
        try {
            await reader.close();
        } finally {
            store.close();
        }
    }
}

function whyNot(outcome: { error: string; skipped: XSkip[] }): string {
    const fixes = [...new Set(outcome.skipped.flatMap((skip) => skip.fix ?? []))];
    return fixes.length > 0 ? `${outcome.error}. To open another way: ${fixes.join("; ")}` : outcome.error;
}

const handlers: RpcHandlers<typeof xApi, XCallContext> = {
    read: async ({ refs: posts, confirm, ...options }, { signal }): Promise<ReadResult> => {
        if (options.deep && !confirm) {
            const { driver, replies, account: signedIn } = options;
            const asked = driver ? { [driver]: X_DRIVERS[driver] } : X_DRIVERS;
            await askBeforeDeep({ drivers: asked, refs: posts, replies, account: signedIn });
        }

        return withReader(signal, async (reader) => ({ posts: await reader.readMany(posts, options) }));
    },

    media: (
        { refs: posts, dir = toolDataDir("x", "media"), maxHeight, all, account: signedIn },
        { signal, progress }
    ) =>
        withReader(signal, async (reader): Promise<MediaResult> => {
            // The replies are needed only when their media is wanted too.
            const options = { replies: all ? undefined : 0, account: signedIn };
            const result: MediaResult = { dir, files: [], failed: [] };

            for (const outcome of await reader.readMany(posts, options)) {
                if (!outcome.ok) {
                    result.failed.push({ ref: outcome.ref, error: whyNot(outcome) });
                    continue;
                }

                const saved = await saveMedia(outcome.conversation, {
                    dir,
                    maxHeight,
                    all,
                    signal,
                    onProgress: progress,
                });
                const looked = await mapPool({
                    items: saved.files,
                    jobs: PROBES_AT_ONCE,
                    signal,
                    task: (file) => lookedAt(file, signal),
                });
                signal?.throwIfAborted();
                result.files.push(...looked);
                result.failed.push(...saved.failed.map(({ postId, error }) => ({ ref: postId, error })));

                if (saved.files.length + saved.failed.length === 0) {
                    const { coverage, skipped } = outcome.conversation;
                    const error = coverage.media
                        ? "the post has no photo and no video"
                        : whyNot({ error: "only the text could be read now, so its media is not known", skipped });
                    result.failed.push({ ref: outcome.ref, error });
                }
            }

            return result;
        }),

    drivers: async (): Promise<DriversResult> => {
        const store = XStore.snapshot();

        try {
            return { drivers: (await driverStatuses(X_DRIVERS, store)).map(driverRow) };
        } finally {
            store.close();
        }
    },
};

/** Calls a method by name with parameters that are checked against its schema. */
export const xCalls = toRpcTable<typeof xApi, XCallContext>(xApi, handlers);
