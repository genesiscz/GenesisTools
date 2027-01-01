import { SafeJSON } from "@genesiscz/utils/json";
import { RpcError } from "@genesiscz/utils/rpc/errors";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { z } from "zod";
import { askedBy, heldForLimit } from "../ai-uses";
import { clipIdOf } from "../studio/build";
import { readVideo, studioDir } from "../studio/store";
import { judgeStudioVideo, type WriterDeps, writeVideo } from "../studio/writer/run";
import type { HandlerContext } from "./handlers";
import type { JobQueue } from "./jobs";
import { type Changed, CLIPS_ERRORS } from "./protocol";

const writeParams = z.object({
    videoId: z.string(),
    language: z.string().optional(),
    notes: z.string().optional(),
    again: z.boolean().optional(),
    brave: z.boolean().optional(),
});
const judgeParams = z.object({ videoId: z.string(), again: z.boolean().optional() });

/** The answer of a job is a file in the folder of the video: a job result names only paths and ids. */
function kept(videoId: string, name: string, answer: unknown) {
    const path = studioDir(videoId, name);
    atomicWriteFileSync(path, SafeJSON.stringify(answer, null, 2));
    return { clipId: clipIdOf({ id: videoId }), path };
}

const STUDIO_PAGE = "the Clips window, page Studio";

export function studioWriterHandlers({
    jobs,
    changed,
    deps,
}: {
    jobs: JobQueue;
    changed: (notice: Changed) => void;
    deps: WriterDeps;
}) {
    jobs.handle("studio.write", writeParams, async (params, { signal, progress, by }) => {
        const onStep = (message: string) => progress(null, message);
        const asked = {
            ...params,
            signal,
            ...askedBy(by, STUDIO_PAGE),
            askVault: by.kind === "person",
            onStep,
        };
        const answer = await writeVideo(asked, deps).catch((error) => {
            throw heldForLimit(error, by);
        });
        changed({ what: "studio", id: params.videoId });
        return kept(params.videoId, "writer-answer.json", answer);
    });
    jobs.handle("studio.judge", judgeParams, async (params, { signal, progress, by }) => {
        const onSentence = (done: number, of: number) => progress(done / of, `Sentence ${done + 1} of ${of}`);
        const asked = {
            ...params,
            signal,
            ...askedBy(by, STUDIO_PAGE),
            askVault: by.kind === "person",
            onSentence,
        };
        const answer = await judgeStudioVideo(asked, deps).catch((error) => {
            throw heldForLimit(error, by);
        });
        changed({ what: "studio", id: params.videoId });
        return kept(params.videoId, "judge-answer.json", answer);
    });

    const start = (
        kind: "studio.write" | "studio.judge",
        label: string,
        params: { videoId: string },
        { by }: HandlerContext
    ) => {
        try {
            readVideo(params.videoId);
        } catch (error) {
            throw new RpcError(CLIPS_ERRORS.refused, error instanceof Error ? error.message : String(error));
        }

        const actor = by();

        if (actor.kind === "person") {
            deps.askAgain();
        }

        const job = jobs.add({ kind, label, target: { clipId: clipIdOf({ id: params.videoId }) }, params, by: actor });
        return { jobId: job.id };
    };

    return {
        "studio.write": (params: z.infer<typeof writeParams>, context: HandlerContext) =>
            start("studio.write", `Writing "${params.videoId}"`, params, context),
        "studio.judge": (params: z.infer<typeof judgeParams>, context: HandlerContext) =>
            start("studio.judge", `Judging "${params.videoId}"`, params, context),
    };
}
