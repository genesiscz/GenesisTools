import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import type { RenderStill } from "../../../clip-still";
import { showClippers, showsClippers } from "../../../clipper";
import { buildCompilation, clipIdOf, isCovered, layPlan, planBuild } from "../../../compilation/build";
import { cardStill } from "../../../compilation/card-still";
import { clipMovie } from "../../../compilation/clip-movie";
import { changeCompilation, redoCompilation, startCompilation, undoCompilation } from "../../../compilation/edit-plan";
import { exportCompilation } from "../../../compilation/export";
import { clearOldParts, forgetCompilation } from "../../../compilation/keep";
import { openFace } from "../../../compilation/open-face";
import type { RenderMovie } from "../../../compilation/render-part";
import { stillOfWhole } from "../../../compilation/still";
import { readCompilation } from "../../../compilation/store";
import { QUALITIES } from "../../../compilation/types";
import {
    chaptersNow,
    compilationDetail,
    compilationList,
    formatsAndFields,
    type WorkNow,
} from "../../../compilation/view";
import type { HandlerContext } from "../../handlers";
import type { JobQueue } from "../../jobs";
import type { Changed, clipsApi } from "../../protocol";
import { answered } from "../../tune-handlers";
import type { compilationMethods } from "./protocol";

type CompilationMethod = (typeof compilationMethods)[number]["name"];

const approved = z.object({ lost: z.array(z.string()), touched: z.array(z.string()) }).optional();
const jobParams = z.object({ id: z.string(), confirmed: z.boolean(), approved, front: z.string().optional() }).strict();
const buildParams = jobParams.extend({ quality: z.enum(QUALITIES) }).strict();

/** Full videos from many clips: the plan, its build and its file. */
export function compilationHandlers({
    jobs,
    changed,
    renderMovie,
    renderStill,
}: {
    jobs: JobQueue;
    changed: (change: Changed) => void;
    renderMovie: RenderMovie;
    renderStill: RenderStill;
}): Pick<RpcHandlers<typeof clipsApi, HandlerContext>, CompilationMethod> {
    const kinds: ReadonlySet<string> = new Set(["compilation.build", "compilation.export"]);
    /** The newest job of this video says whether it works or could not be made. */
    const workOf = (id: string): WorkNow => {
        const own = jobs.list().filter(({ kind, target }) => kinds.has(kind) && target.url === id);
        const open = own.find(({ state }) => state === "queued" || state === "running");
        const newest = [...own].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
        return { jobId: open?.id ?? null, failed: newest?.state === "failed" };
    };
    const detail = (id: string) => compilationDetail(id, workOf(id));
    const told = (id: string) => {
        changed({ what: "compilation", id });
        changed({ what: "clip", id: clipIdOf(id) });
    };
    const settledDetail = async (id: string) => {
        told(id);
        return detail(id);
    };
    const list = async () => ({ compilations: await compilationList(workOf), ...formatsAndFields() });

    jobs.handle(
        "compilation.build",
        buildParams,
        async ({ id, quality, confirmed, approved, front }, { signal, progress }) => {
            const deps = { renderExport: renderMovie };
            const request = { id, quality, confirmed, approved, front, deps, signal, progress };
            const { clipId, movie } = await buildCompilation(request);
            clearOldParts();
            told(id);
            return { clipId, path: movie };
        }
    );
    jobs.handle("compilation.export", jobParams, async ({ id, confirmed, approved, front }, { signal, progress }) => {
        const deps = { renderExport: renderMovie };
        const request = { id, confirmed, approved, front, deps, signal, progress };
        const { path, clipId, loudness } = await exportCompilation(request);
        told(id);
        return { clipId, path, loudness };
    });

    return {
        "compilation.list": list,
        "compilation.new": (wanted) =>
            answered(() => {
                return settledDetail(startCompilation(wanted).id);
            }),
        "compilation.get": ({ id }) => answered(() => detail(id)),
        "compilation.set": ({ id, change }) =>
            answered(async () => {
                await changeCompilation(id, change);
                return settledDetail(id);
            }),
        "compilation.reset": ({ id, items }) =>
            answered(async () => {
                await layPlan(id, new Set(items));
                return settledDetail(id);
            }),
        "compilation.undo": ({ id }) =>
            answered(async () => {
                await undoCompilation(id);
                return settledDetail(id);
            }),
        "compilation.redo": ({ id }) =>
            answered(async () => {
                await redoCompilation(id);
                return settledDetail(id);
            }),
        "compilation.forget": ({ id }) =>
            answered(async () => {
                if (workOf(id).jobId) {
                    throw new Error("This video is being made at the moment. Stop that first.");
                }

                forgetCompilation(id);
                told(id);
                return { compilations: (await list()).compilations };
            }),
        "compilation.build": ({ id, quality, confirmed, seen, front }, { by }) =>
            answered(async () => {
                const { clipId, ask } = await planBuild(id, quality);

                // His yes is for what stood on his screen. What would go now and was not there is asked about again.
                if (ask && !(confirmed && seen && isCovered(ask, seen))) {
                    return { status: "confirm" as const, ...ask };
                }

                const { title } = readCompilation(id);
                const job = jobs.add({
                    kind: "compilation.build",
                    label: `Building "${title}"`,
                    target: { clipId, url: id },
                    params: {
                        id,
                        quality,
                        front,
                        confirmed: confirmed ?? false,
                        // The job asks again when more would go than what was on the screen with the yes.
                        ...(confirmed ? { approved: seen ?? { lost: [], touched: [] } } : {}),
                    } satisfies z.infer<typeof buildParams>,
                    by: by(),
                });
                return { status: "started" as const, jobId: job.id };
            }),
        "compilation.export": ({ id, confirmed, seen, front }, { by }) =>
            answered(async () => {
                const { clipId, ask } = await planBuild(id, "full");

                if (ask && !(confirmed && seen && isCovered(ask, seen))) {
                    return { status: "confirm" as const, ...ask };
                }

                const { title } = readCompilation(id);
                const job = jobs.add({
                    kind: "compilation.export",
                    label: `Making the file of "${title}"`,
                    target: { clipId, url: id },
                    params: {
                        id,
                        front,
                        confirmed: confirmed ?? false,
                        ...(confirmed ? { approved: seen ?? { lost: [], touched: [] } } : {}),
                    } satisfies z.infer<typeof jobParams>,
                    by: by(),
                });
                return { status: "started" as const, jobId: job.id };
            }),
        "compilation.chapters": ({ id }) => answered(() => chaptersNow(id)),
        "compilation.still": ({ id, atSec, width }, { signal }) =>
            answered(() => stillOfWhole({ id, atSec, width, render: renderStill, signal })),
        "compilation.card": (wanted) => answered(() => cardStill(wanted)),
        "compilation.movie": ({ id, entry }, { signal }) =>
            answered(() => clipMovie({ id, entry, render: renderMovie, signal })),
        "compilation.face": ({ id, entry }) => answered(() => openFace(id, entry)),
        "compilation.clippers": ({ streamer, shown }) => {
            if (shown !== undefined) {
                showClippers(streamer, shown);
                changed({ what: "streamer", id: streamer });
            }

            return { streamer, shown: showsClippers(streamer) };
        },
    };
}
