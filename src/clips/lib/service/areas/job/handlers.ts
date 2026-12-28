import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { RpcError } from "@genesiscz/utils/rpc/errors";
import { type Auto, changeAuto, nightWords, readAuto, setPaused } from "../../../auto";
import type { HandlerContext } from "../../handlers";
import { stoppedWords, workLine, workRows } from "../../job-work";
import type { JobQueue } from "../../jobs";
import { type Changed, CLIPS_ERRORS, type clipsApi, type Job } from "../../protocol";
import { workAsks } from "../../work-asks";

type JobMethod = "work.get" | "work.list" | "job.first" | "job.again" | "queue.pause" | "night.get" | "night.set";

const NOT_KEPT = "The disk is full, so the app forgets this when it is started again.";

/** "Stop all" stands beside the limits in the file, and it is not one of them. */
const nightOf = ({ paused: _paused, ...limits }: Auto) => ({ ...limits, say: nightWords(limits) });

/** The foot line of the window and its panel "At work". */
export function jobHandlers({
    jobs,
    changed,
    forgetMac,
}: {
    jobs: JobQueue;
    changed: (change: Changed) => void;
    /** The next look at the queue reads the settings again. */
    forgetMac: () => void;
}): Pick<RpcHandlers<typeof clipsApi, HandlerContext>, JobMethod> {
    const found = (job: Job | undefined, why: string) => {
        if (!job) {
            throw new RpcError(CLIPS_ERRORS.refused, why);
        }

        return { job };
    };
    /** What waited for the night may start now, and the other way round. */
    const lookAgain = () => {
        forgetMac();
        jobs.look();
        changed({ what: "work", id: null });
    };
    let later: ReturnType<typeof setTimeout> | undefined;
    /** Writes down what he pressed. When even the mark for a full disk fails, it is tried again until there is room. */
    const keep = async (paused: boolean): Promise<boolean> => {
        const isKept = await setPaused(paused);
        forgetMac();

        if (isKept) {
            jobs.pressed(null);
        } else {
            later = setTimeout(() => void keep(paused), 10_000);
            later.unref();
        }

        lookAgain();
        return isKept;
    };
    return {
        "work.get": () => workLine(jobs),
        "work.list": () => ({
            paused: jobs.macSeen()?.paused ?? false,
            stopping: jobs.isStopping(),
            program: jobs.macSeen()?.program ?? null,
            beside: jobs.register.working(),
            rows: workRows(jobs),
            asks: workAsks(jobs),
        }),
        "job.first": ({ jobId }, { by }) => found(jobs.first(jobId, by()), "This has ended, so it cannot go first."),
        "job.again": ({ jobId }, { by }) =>
            found(
                jobs.again(jobId, by()),
                "This does not start again from here: it is done or still at work, or it needs a new click where it began."
            ),
        "night.get": async () => nightOf(await readAuto()),
        "night.set": async (limits) => {
            const night = nightOf(await changeAuto(() => limits));
            lookAgain();
            return night;
        },
        "queue.pause": async ({ paused }) => {
            clearTimeout(later);
            jobs.pressed(paused);

            // Everything stops first. Writing it down can fail on a full disk, and that is no reason to go on.
            if (paused) {
                jobs.stopAll();
            }

            const isKept = await keep(paused);
            return {
                ...workLine(jobs),
                paused,
                ...(paused ? { say: isKept ? stoppedWords(jobs) : `${stoppedWords(jobs)} ${NOT_KEPT}` } : {}),
            };
        },
    };
}
