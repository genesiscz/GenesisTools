import { CLIP_PLATFORMS } from "../channels";
import { isLiveChatSaved } from "../chat-load";
import { SITE_NAMES } from "../publishers/post-place";
import type { Work } from "./areas/job/protocol";
import { STOPPING } from "./job-desk";
import { jobName, whatCame } from "./job-names";
import { isOpen, type SavedJob } from "./job-store";
import type { JobQueue } from "./jobs";
import { stillFor } from "./queue-rules";
import { workAsks } from "./work-asks";

/** One clip alone is not counted: "The clip "Bridge": Choosing the effects". */
function lineOf(saved: SavedJob): string {
    const { step } = saved;
    const name = jobName(saved);
    return step ? `${name}: ${step.text}${step.of > 1 ? ` (${step.at} of ${step.of})` : ""}` : name;
}

/** The one line at the foot of the side list. A run whose next step waits counts as waiting. */
export function workLine(jobs: JobQueue): Work {
    const open = jobs.saved().filter(isOpen);
    const running = open.filter(({ job }) => job.state === "running" && !jobs.waitOf(job.id));
    // What a person asked for is what he wants to read about.
    const [now] = [...running].sort((a, b) => Number(a.by.kind === "app") - Number(b.by.kind === "app"));
    const waits = open.flatMap(({ job }) => jobs.waitOf(job.id) ?? []);
    // A full disk comes first: only he can do something about it.
    const wait = waits.find(({ code }) => code === "disk") ?? waits[0];
    const [beside] = jobs.register.working();
    const stopping = jobs.isStopping();
    const paused = stopping || (jobs.macSeen()?.paused ?? false);
    return {
        running: running.length,
        waiting: open.length - running.length,
        needsYou: waits.filter(({ code }) => code === "person").length + workAsks(jobs).length,
        say: paused
            ? stoppedWords(jobs)
            : now
              ? lineOf(now)
              : (wait?.say ?? (beside ? `${beside}…` : "Nothing to do.")),
        share: now?.job.progress ?? null,
        paused,
        stopping,
    };
}

const siteOf = ({ job }: SavedJob) => {
    const platform = CLIP_PLATFORMS.find((item) => item === job.target.url);
    return platform ? SITE_NAMES[platform] : "the site";
};

const LIVE_CHAT = "The chat of a stream that runs now is still written down, because nobody can load it later.";

/** "Stopped" stands there only when the last program and the last load have really ended. */
export function stoppedWords(jobs: JobQueue): string {
    const [post] = jobs.ending().onTheWay;

    if (jobs.isStopping()) {
        return STOPPING;
    }

    const clicked = [...new Set(jobs.register.startedSinceStop())];

    return [
        "You stopped all work.",
        ...(clicked.length > 0 ? [`What you clicked since then still runs: ${clicked.join(", ")}.`] : []),
        ...(post ? [`A post is on its way to ${siteOf(post)} and cannot be stopped.`] : []),
        ...(isLiveChatSaved() ? [LIVE_CHAT] : []),
    ].join(" ");
}

const MOST_ENDED = 12;

/** Seconds that a job still needs, counted from its own share; null before that says anything. */
function leftSec({ job, startedAt }: SavedJob, at: number): number | null {
    const share = job.progress ?? 0;
    return job.state === "running" && startedAt && share >= 0.05
        ? Math.round((((at - Date.parse(startedAt)) / share) * (1 - share)) / 1000)
        : null;
}

/** The rows of "At work": what runs, what waits and why, and the last ones that ended. */
export function workRows(jobs: JobQueue, at = Date.now()) {
    const saved = jobs.saved();
    const paused = jobs.macSeen()?.paused ?? false;
    const onTheWay = new Set(paused ? jobs.ending().onTheWay.map(({ job }) => job.id) : []);
    const running = saved.filter(({ job }) => job.state === "running");
    const queued = saved.filter(({ job }) => job.state === "queued");
    const ended = saved.filter((item) => !isOpen(item)).slice(-MOST_ENDED);
    const isNext = (a: SavedJob, b: SavedJob) => Number(b.first) - Number(a.first) || Number(a.idle) - Number(b.idle);
    return [...running, ...queued.sort(isNext), ...ended.reverse()].map((item) => {
        const waits = jobs.waitOf(item.job.id);
        const { by, first, idle, step } = item;
        const job = onTheWay.has(item.job.id)
            ? { ...item.job, message: `This one is on its way to ${siteOf(item)} and cannot be stopped.` }
            : jobs.shown(item.job);
        return {
            ...{ job: { ...job, label: jobName(item) }, by, first, idle, step, waits: isOpen(item) ? waits : null },
            detail: item.detail ?? whatCame(item),
            leftSec: waits ? null : leftSec(item, at),
            stuck: waits ? null : stillFor(item, at),
        };
    });
}
