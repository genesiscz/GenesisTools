import { z } from "zod";
import type { Actor } from "../decision";
import { plainError } from "../plain-error";
import { type PrepareRequest, prepareClips, prepareWords } from "../prepare";
import { type Gate, newRun, runOf } from "../prepare/follow";
import type { PrepareDeps } from "../prepare/live";
import type { MomentsInput } from "../prepare/moments";
import { listPrepareFiles, type PrepareRun, type PrepareStep } from "../prepare/state";
import { streamTitle } from "../stream-title";
import { addChat, followChat } from "./chat-watch";
import { prepareName } from "./job-names";
import { stepLane } from "./job-rules";
import type { JobContext } from "./job-runners";
import { isOpen, type SavedJob } from "./job-store";
import type { JobQueue } from "./jobs";
import type { Changed } from "./protocol";
import { STOPPED_IN_THE_MIDDLE } from "./queue-rules";
import { transcribeByItselfQuietly } from "./transcribe-handlers";

const requestSchema = z.object({
    source: z.string().min(1),
    count: z.number().int().nonnegative().optional(),
    fromSec: z.number().nonnegative().optional(),
    toSec: z.number().positive().optional(),
    maxMinutes: z.number().positive().optional(),
    chat: z.boolean().optional(),
    waitsForChat: z.boolean().optional(),
}) satisfies z.ZodType<PrepareRequest>;

/** What a run is asked for: clips of a source, or the words of the clips that are there. */
const runSchema = z.union([z.object({ request: requestSchema }).strict(), z.object({ words: z.string() }).strict()]);
type RunParams = z.infer<typeof runSchema>;

/** A run that ended says why in a sentence. The terminal gets the words of the program. */
function shownRun(run: PrepareRun): PrepareRun {
    if (run.state === "running" || !run.message) {
        return run;
    }

    const { say, details } = plainError(run.message, "The clips could not be made.");
    return { ...run, message: say, details };
}

export interface PrepareRunsParts {
    jobs: JobQueue;
    deps: PrepareDeps;
    changed: (change: Changed) => void;
    /** Tells the windows about a run that moved. */
    moved: (run: PrepareRun) => void;
}

/**
 * The preparations. A run is one job, and it asks the queue for a turn before each of its steps, so a preview that a
 * person waits for runs between two steps. When the service ends in the middle, the next one goes on with the job, and
 * `prepared/<source>.json` says which steps are done.
 */
export class PrepareRuns {
    private readonly rows = new Map<string, PrepareRun>();

    constructor(private readonly parts: PrepareRunsParts) {
        parts.jobs.handle("prepare", runSchema, (params, context) => this.run(params, context));
    }

    /** The runs of this service, the newest first, then what earlier ones left on the disk. */
    list(): PrepareRun[] {
        const { jobs } = this.parts;
        const mine = jobs.saved().filter(({ job }) => job.kind === "prepare");
        // One that ended in this service still says how; one that ended before is what its file says.
        const live = mine
            .filter((saved) => isOpen(saved) || this.rows.has(saved.job.id))
            .map((saved) => this.rowOf(saved));
        const shown = new Set(live.map((row) => row.sourceId));
        return [
            ...live.reverse(),
            // One that only found the moments has no clip to show.
            ...listPrepareFiles().flatMap((file) =>
                shown.has(file.source.id) || file.asked.count === 0 ? [] : [shownRun(runOf(file))]
            ),
        ];
    }

    start(request: PrepareRequest, by: Actor, label = prepareName(request.source)): PrepareRun {
        return this.add({ request }, { label, url: request.source, by });
    }

    /** The words of every clip of a source that has none. Only after a person said yes to this question. */
    words(sourceId: string, yes: { shown: string; by: Actor }): PrepareRun {
        const file = listPrepareFiles().find((item) => item.source.id === sourceId);
        const label = `Words of ${file ? `"${streamTitle(file.source.title)}"` : "a stream"}`;
        return this.add({ words: sourceId }, { label, url: file?.source.from ?? sourceId, ...yes });
    }

    stop(id: string): PrepareRun | undefined {
        const saved = this.parts.jobs.saved().find((item) => item.job.id === id && item.job.kind === "prepare");

        if (!saved || !isOpen(saved)) {
            return undefined;
        }

        const row = this.rowOf(saved);
        this.parts.jobs.cancel(id);
        return row;
    }

    private add(
        params: RunParams,
        { label, url, by, shown }: { label: string; url: string; by: Actor; shown?: string }
    ): PrepareRun {
        const { jobs } = this.parts;
        const job = jobs.add({
            kind: "prepare",
            key: `prepare ${"words" in params ? "words " : ""}${url}`,
            label,
            target: { url },
            params,
            by,
            yes: shown === undefined ? null : { to: "transcribe", shown, at: new Date().toISOString() },
        });
        return this.rowOf({ job, params });
    }

    /** A run that waits says why. One that another service began shows how far that came. */
    private rowOf({ job, params }: Pick<SavedJob, "job" | "params">): PrepareRun {
        const known = this.rows.get(job.id);
        const wait = this.parts.jobs.waitOf(job.id)?.say;

        if (known) {
            // A run that found no room has ended here, and it goes on by itself. An open job never says "failed".
            return wait
                ? { ...known, state: known.state === "failed" ? "running" : known.state, message: wait }
                : known;
        }

        const asked = runSchema.safeParse(params).data;
        const words = asked && "words" in asked ? asked.words : null;
        const source = asked && "request" in asked ? asked.request.source : (job.target.url ?? "");
        const file = listPrepareFiles().find((item) => item.source.id === words || item.source.from === source);
        const saved = file ? runOf(file, job.id) : newRun(job.id, source);
        return { ...saved, state: "running", message: wait ?? null };
    }

    private async run(params: RunParams, { id, by, signal, progress }: JobContext) {
        const { deps, jobs } = this.parts;
        const startChat: MomentsInput["startChat"] = (vodId, range) => addChat(jobs, vodId, by, range);
        const options = {
            id,
            signal,
            deps: { ...deps, moments: (input: MomentsInput) => deps.moments({ ...input, startChat }) },
            gate: this.gate(id, params, { signal, progress }),
            onRun: (now: PrepareRun) => {
                const { stopping } = this.parts.jobs.ending();
                const isAll = now.state === "stopped" && stopping.some(({ job }) => job.id === id);
                const row = isAll ? { ...now, message: STOPPED_IN_THE_MIDDLE } : shownRun(now);
                this.rows.set(id, row);
                this.parts.moved(row);
            },
        };

        const row = await ("words" in params
            ? prepareWords(params.words, options)
            : prepareClips(params.request, options));
        if (row.sourceId && "request" in params) {
            await transcribeByItselfQuietly(jobs, row.sourceId);
        }

        return row.sourceId ? { vodId: row.sourceId } : null;
    }

    private gate(id: string, asked: RunParams, { signal, progress }: Pick<JobContext, "signal" | "progress">): Gate {
        const { jobs, changed } = this.parts;
        const tell = (step: PrepareStep, sourceId: string | null, clipId: string | null) => {
            if (clipId || step === "cut") {
                changed({ what: "clip", id: clipId });
            } else if (step === "find" && sourceId) {
                changed({ what: "recording", id: sourceId });
                followChat(sourceId, changed);
            }
        };
        return ({ step, label, sourceId, clipId }, work) => {
            const row = this.rows.get(id);
            const site = sourceId?.split("-")[0] ?? "";
            // An address or a streamer's name leads to one stream, and from then on the job is called like it.
            const isStream = "request" in asked && /^(?:twitch|kick|youtube)-/u.test(sourceId ?? "");
            const what = "request" in asked && asked.request.count === 0 ? "Moments" : "Clips";
            const name = isStream && row?.title ? `${what} of "${streamTitle(row.title)}"` : undefined;
            return jobs.turn(
                id,
                {
                    label: name,
                    lane: stepLane(step, site),
                    step: { at: row?.clip ?? 0, of: row?.clips ?? 0, text: label },
                    target: {
                        ...(sourceId ? { vodId: sourceId } : {}),
                        ...(clipId ? { clipId } : {}),
                        url: `${step}:${sourceId ?? "?"}`,
                    },
                },
                async () => {
                    const answer = await work({ signal, progress: (fraction) => progress(fraction) });
                    tell(step, sourceId, clipId);
                    return answer;
                }
            );
        };
    }
}
