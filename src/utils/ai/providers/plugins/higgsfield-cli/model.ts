import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
    Experimental_VideoModelV4 as VideoModelV4,
    Experimental_VideoModelV4CallOptions as VideoModelV4CallOptions,
} from "@ai-sdk/provider";
import { HIGGSFIELD_CLI_MEDIA } from "@genesiscz/utils/ai/catalog/media/higgsfield-cli";
import type { MediaAsk } from "@genesiscz/utils/ai/catalog/media/types";
import { removeRecursive } from "@genesiscz/utils/fs/remove";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import type { FailureCode, MediaFeatures } from "../../plugin-types";
import { framesOf, NotSentError, ownOptions } from "../../rest-video-model";

/**
 * The installed command line tool of Higgsfield, for the credits of its web plan. The person signs in with the tool, and
 * this program never sees that login. Its commands are read from its README at fd21e7c; the names in its JSON beside
 * "status" and "result_url" are a guess, and nothing here was tried against the real tool.
 */

export const HIGGSFIELD_CLI = "higgsfield-cli";
export const HIGGSFIELD_TOOL = "higgsfield";
export type RunTool = (args: readonly string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

const ANSWER_MS = 120_000;
/** States of a job that will never have a result. */
const ENDED: ReadonlySet<string> = new Set(["failed", "nsfw", "canceled", "cancelled"]);

export const runHiggsfield: RunTool = async (args) => {
    const child = Bun.spawn([HIGGSFIELD_TOOL, ...args], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: ANSWER_MS,
    });
    const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    return { code, stdout, stderr };
};

class ToolError extends Error {}

async function asked(run: RunTool, args: readonly string[]): Promise<unknown> {
    const { code, stdout, stderr } = await run([...args, "--json"]);

    if (code !== 0) {
        throw new ToolError(stderr.trim().slice(0, 300) || `The Higgsfield tool ended with code ${code}`);
    }

    return SafeJSON.parse(stdout, { strict: true });
}

const jobSchema = z.looseObject({
    id: z.string().min(1),
    status: z.string().optional(),
    result_url: z.string().nullish(),
    created_at: z.string().optional(),
    prompt: z.string().optional(),
});
const jobsOf = (answer: unknown) => z.array(jobSchema).parse([answer].flat());

function argsOf({
    model,
    ask,
    first,
}: {
    model: string;
    ask: Pick<MediaAsk, "prompt" | "aspect" | "seconds" | "size">;
    first?: string;
}): string[] {
    const { prompt, aspect, seconds, size } = ask;
    return [
        model,
        "--prompt",
        prompt,
        ...(aspect ? ["--aspect_ratio", aspect] : []),
        ...(seconds ? ["--duration", String(Math.ceil(seconds))] : []),
        ...(size ? ["--resolution", size] : []),
        ...(first ? ["--start-image", first] : []),
    ];
}

/** The tool takes a path, so the first picture is written down for it. `folder` is this run's own, to remove after. */
function firstPicture(ask: VideoModelV4CallOptions): { path: string; folder?: string } | undefined {
    const { first } = framesOf(ask);

    if (!first) {
        return undefined;
    }

    if (first.type === "url") {
        return { path: first.url };
    }

    const folder = mkdtempSync(join(tmpdir(), "higgsfield-"));
    const path = join(folder, `first.${first.mediaType.split("/")[1] ?? "png"}`);

    try {
        writeFileSync(path, typeof first.data === "string" ? Buffer.from(first.data, "base64") : first.data);
    } catch (error) {
        removeRecursive(folder);
        throw error;
    }

    return { path, folder };
}

/** "generate create" without --wait answers the id of the service at once, so a restart of the Mac loses nothing. */
export function higgsfieldCliModel(run: RunTool, modelId: string): VideoModelV4 {
    const response = () => ({ timestamp: new Date(), modelId, headers: undefined });

    return {
        specificationVersion: "v4",
        provider: HIGGSFIELD_CLI,
        modelId,
        maxVideosPerCall: 1,

        async doStart(ask) {
            const { prompt, aspectRatio: aspect, duration: seconds } = ask;
            const { resolution: size } = ownOptions(ask, HIGGSFIELD_CLI);

            if (!prompt) {
                throw new NotSentError("The Higgsfield tool needs words");
            }

            let first: ReturnType<typeof firstPicture>;

            // The tool was not run yet, so a picture that cannot be written down costs nothing.
            try {
                first = firstPicture(ask);
            } catch (error) {
                throw new NotSentError(error instanceof Error ? error.message : String(error), { cause: error });
            }

            const args = argsOf({ model: modelId, ask: { prompt, aspect, seconds, size }, first: first?.path });
            let answer: unknown;

            // The tool uploads the picture while it runs, so the copy goes when it has ended, however it ended.
            try {
                answer = await asked(run, ["generate", "create", ...args]);
            } finally {
                if (first?.folder) {
                    removeRecursive(first.folder);
                }
            }

            const [job] = jobsOf(answer);

            if (!job) {
                throw new Error("The Higgsfield tool named no job");
            }

            return { operation: { id: job.id }, warnings: [], response: response() };
        },

        async doStatus({ operation }) {
            const { id } = z.object({ id: z.string() }).parse(operation);
            const [job] = jobsOf(await asked(run, ["generate", "get", id]));

            const state = job?.status?.toLowerCase();

            if (state === "completed") {
                // The name of the address is a guess: a finished job without it must not be asked forever.
                if (!job?.result_url) {
                    const error = `completed without a result address (job ${id})`;
                    return { status: "error", error, response: response() };
                }

                const video = { type: "url" as const, url: job.result_url, mediaType: "video/mp4" };
                return { status: "completed", videos: [video], warnings: [], response: response() };
            }

            return state && ENDED.has(state)
                ? { status: "error", error: state, response: response() }
                : { status: "pending", response: response() };
        },
    };
}

/** Which words of the tool prove that no job runs. Anything else is a lost answer. */
function failureOf(text: string): FailureCode | null {
    if (/session expired|not authenticated|auth login/i.test(text)) {
        return "auth";
    }

    if (/insufficient|not enough credits/i.test(text)) {
        return "empty";
    }

    return /unknown model/i.test(text) ? "bad-ask" : null;
}

const CLOCK_MS = 2_000;

export const higgsfieldCliMedia = (run: RunTool): MediaFeatures => ({
    offers: HIGGSFIELD_CLI_MEDIA,
    repeat: { how: "search" },
    explain(error) {
        if (typeof error === "string") {
            const code = error === "nsfw" ? "refused" : "failed";
            return { code, text: code === "refused" ? "Higgsfield refused the content." : `Higgsfield: ${error}.` };
        }

        const code = error instanceof ToolError ? failureOf(error.message) : null;
        return code && { code, text: `Higgsfield: ${error instanceof Error ? error.message : ""}` };
    },
    /** One job with these words since the order was sent. Two of them are a question for a person. */
    async find({ order }) {
        const since = Date.parse(order.sentAt ?? order.askedAt) - CLOCK_MS;
        const jobs = jobsOf(await asked(run, ["generate", "list"]));
        const mine = jobs.filter((job) => job.prompt === order.ask.prompt && Date.parse(job.created_at ?? "") >= since);
        return mine.length === 1 && mine[0] ? { id: mine[0].id } : null;
    },
    async quote({ ask, model }) {
        const answer = await asked(run, ["generate", "cost", ...argsOf({ model, ask })]);
        return { usd: null, credits: z.looseObject({ credits: z.number() }).parse(answer).credits };
    },
});
