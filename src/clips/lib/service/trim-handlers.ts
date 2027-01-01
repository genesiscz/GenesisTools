import { RpcError } from "@genesiscz/utils/rpc/errors";
import { probeVideo } from "@genesiscz/utils/video/probe";
import { z } from "zod";
import type { Clip } from "../clip";
import { type LoadLonger, loadAhead, readAhead } from "../longer-movie";
import { trimClip } from "../trim";
import type { HandlerContext } from "./handlers";
import { aheadName } from "./job-names";
import type { JobQueue } from "./jobs";
import { type Changed, CLIPS_ERRORS } from "./protocol";
import { type DoorParts, type Shape, shapeDoors } from "./shape-doors";

export function trimHandlers({
    jobs,
    clipOf,
    detail,
    changed,
    load,
}: {
    jobs: JobQueue;
    clipOf: (clipId: string) => Clip;
    detail: DoorParts["detail"];
    changed: (notice: Changed) => void;
    load: LoadLonger;
}) {
    const doors = shapeDoors({ clipOf, detail, changed });
    jobs.handle("clip.ahead", z.object({ clipId: z.string() }), async ({ clipId }, { signal }) => {
        // The clip can have grown while the job waited.
        const now = clipOf(clipId);
        const { height } = await probeVideo({ input: now.movie, hdr: "allow", signal });
        await loadAhead(now, { load, height, signal });
        return { clipId };
    });
    return {
        "clip.trim": async (
            { clipId, format, ...ends }: Shape & { fromSec: number; toSec: number },
            { signal }: { signal: AbortSignal }
        ) => {
            const shape = { clipId, format };
            clipOf(clipId);
            const trim = () => trimClip(clipId, ends, { load, signal });
            const done = await doors.inClip(shape, trim).catch((error) => {
                throw new RpcError(CLIPS_ERRORS.refused, error instanceof Error ? error.message : String(error));
            });
            return {
                ...(await doors.answer(shape, [])),
                shiftedSec: done.shiftedSec,
                loaded: done.loaded,
            };
        },
        "clip.ahead": ({ clipId }: { clipId: string }, { by }: HandlerContext) => {
            const clip = clipOf(clipId);

            if (!clip.source.url || clip.source.site === "file" || readAhead(clip)) {
                return { jobId: null };
            }

            const job = jobs.add({
                kind: "clip.ahead",
                label: aheadName(clipId),
                target: { clipId },
                params: { clipId },
                by: by(),
            });
            return { jobId: job.id };
        },
    };
}
