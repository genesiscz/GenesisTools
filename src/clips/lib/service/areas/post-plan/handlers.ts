import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { readPaused } from "../../../auto";
import { CLIP_PLATFORMS } from "../../../channels";
import type { Actor } from "../../../decision";
import type { PostingDeps } from "../../../publishers/deps";
import { planFacts } from "../../../publishers/plan-facts";
import { sendDuePost } from "../../../publishers/plan-run";
import { PLAN_TASK } from "../../../publishers/plan-task";
import { isAsked, isDue, isWaiting } from "../../../publishers/post-clock";
import { markStopped } from "../../../publishers/post-end";
import { planDays, planRows } from "../../../publishers/post-place";
import { listPosts, type PostRecord, postRows, readPost } from "../../../publishers/post-record";
import { siteMayHaveIt } from "../../../publishers/reach";
import type { HandlerContext } from "../../handlers";
import { postName } from "../../job-names";
import { POST_JOBS, postDueParams } from "../../job-rules";
import type { JobQueue } from "../../jobs";
import type { Changed, clipsApi, Job } from "../../protocol";

const CLOCK: Actor = { kind: "app", name: "the clock of the posts", session: null };
type PostPlanMethod = "post.plan" | "post.due" | "queue.alarm";

export const TOO_LATE_TO_STOP = "It is too late to stop it: the site may have the post already. Look there.";

/**
 * A person stopped the job of a post, and the clock must not take that post up again. It is written before the job is
 * cut. False: the site may have the post already, so the job is left alone until it knows what became of it.
 */
export function stopPost(job: Job): boolean {
    const platform = CLIP_PLATFORMS.find((item) => item === job.target.url);
    const isPost = POST_JOBS.has(job.kind) && job.target.clipId && platform;
    return isPost ? markStopped(job.target.clipId ?? "", platform, Date.now()) : true;
}

/** Why a try of the clock put nothing at the site, for its job. Null: the site has it or may have it. */
function whyNot(record: PostRecord | null): string | null {
    if (!record || record.state === "published" || siteMayHaveIt(record.clipId, record.platform)) {
        return null;
    }

    return record.message ?? "Nothing was sent at this try.";
}

/** The posts as rows with what is known about them now, and the clock that sends them. Reads saved data only. */
export async function readPlan(jobs: JobQueue, posting: PostingDeps) {
    const rows = postRows();
    const records = rows.flatMap((row) => (row.ok ? [row.value] : []));
    const paused = await readPaused();
    const facts = planFacts({ records, jobs: jobs.list(), now: posting.host.now(), paused });
    return {
        records,
        rows: planRows(records, facts),
        unreadable: rows.flatMap((row) => (row.ok ? [] : [{ path: row.path, why: row.why }])),
        clock: { ...(await posting.clock.read()), paused },
    };
}

export function postPlanHandlers({
    jobs,
    changed,
    posting,
}: {
    jobs: JobQueue;
    changed: (change: Changed) => void;
    posting: PostingDeps;
}): Pick<RpcHandlers<typeof clipsApi, HandlerContext>, PostPlanMethod> {
    jobs.handle("post.due", postDueParams, async ({ clipId, platform }, { signal, progress }) => {
        try {
            const before = readPost(clipId, platform);
            const sent = await sendDuePost(posting, { clipId, platform }, { signal, progress });
            // One that was not due needs no reason: nothing was to do.
            const wasDue = before !== null && isDue(before, posting.host.now());
            const why = wasDue ? whyNot(sent ?? readPost(clipId, platform)) : null;

            if (why) {
                throw new Error(why);
            }
        } finally {
            changed({ what: "post", id: clipId });
            changed({ what: "clip", id: clipId });
        }

        return { clipId };
    });
    return {
        "post.plan": async ({ from, to }) => {
            const { rows, clock, unreadable } = await readPlan(jobs, posting);
            const days = planDays(rows).filter(({ day }) => (!from || day >= from) && (!to || day <= to));
            return { days, clock, unreadable };
        },
        "post.due": ({ clipId, platform }) => ({
            job: jobs.add({
                kind: "post.due",
                label: postName(clipId, platform),
                target: { clipId, url: platform },
                params: { clipId, platform },
                by: CLOCK,
                // He approved this minute, so no room that the app keeps free holds it back.
                first: true,
            }),
        }),
        "queue.alarm": async () => {
            const now = posting.host.now();
            const waiting = listPosts().some((record) => isWaiting(record, now) || isAsked(record, now));

            if (waiting) {
                await posting.arm();
            }

            await posting.clock.start();
            const clock = await posting.clock.read();
            return { daemon: clock.daemon, tasks: clock.armed ? [PLAN_TASK] : [] };
        },
    };
}
