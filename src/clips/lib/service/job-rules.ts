import { z } from "zod";
import { CLIP_PLATFORMS } from "../channels";
import type { Actor } from "../decision";
import type { PrepareStep } from "../prepare/state";
import type { AfterStop, JobRequest, SavedJob } from "./job-store";
import type { Job, JobKind } from "./protocol";
import { type Ask, type Lane, type MacNow, nextTurns } from "./queue-rules";

export interface JobRule {
    /** A function where it depends on the site of the recording or on who makes the part. */
    lane: Lane | ((saved: SavedJob, site: string | null) => Lane);
    /** A function where only some of its jobs need a click. */
    afterStop: AfterStop | ((params: SavedJob["params"]) => AfterStop);
    needsYes?: "transcribe" | "spend";
    /** Nobody waits for it, so it stands behind all others and makes room. */
    idle?: true;
    /** It asks for a lane before each of its steps, and holds none itself. */
    holdsNoLane?: true;
    /** It starts without a network too: its own record says that the network was away, and when it is too late. */
    triesOffline?: true;
}

const step = { lane: "heavy", afterStop: "again" } as const;
/** A cut from Kick and Twitch is a copy. One from YouTube is encoded again, so it is heavy. */
const cut: JobRule = { lane: (_saved, site) => (site === "youtube" ? "heavy" : "net"), afterStop: "again" };

/** One row for each kind of protocol.ts. A kind without a row does not compile. */
export const JOB_RULES: Readonly<Record<JobKind, JobRule>> = {
    "recording.open": step,
    // One run is one job. It asks for the lane of each step, so a preview that he waits for goes in between.
    prepare: { lane: "wait", afterStop: (params) => ("words" in params ? "ask" : "resume"), holdsNoLane: true },
    "recording.measure": { lane: "heavy", afterStop: "resume" },
    // About one request a second for an hour: it waits more than it works, and it goes on where it stood.
    "recording.chat": { lane: "wait", afterStop: "resume" },
    // It only waits for the model, and each finished piece is kept.
    "recording.read": { lane: "wait", afterStop: "resume" },
    // Each written part is kept, so it goes on. It works the Mac for long, so it holds his yes.
    "recording.transcribe": { lane: "heavy", afterStop: "resume", needsYes: "transcribe" },
    "clip.ahead": { ...cut, idle: true },
    "captions.preview": step,
    "audience.preview": step,
    "captions.pictures": { ...step, idle: true },
    "clip.cut": cut,
    // A file is copied on this disk, which needs no network.
    // What is done stands in the take, so a restart goes on with the rest.
    "browse.take": { lane: "net", afterStop: "again" },
    "clip.add": { lane: ({ params }) => (typeof params.path === "string" ? "wait" : "net"), afterStop: "again" },
    "clip.quality": cut,
    "clip.movie": cut,
    "clip.scan": step,
    "clip.propose": step,
    "clip.point": step,
    "clip.pair": step,
    "clip.preview": step,
    "clip.export": step,
    "clip.transcribe": { lane: "heavy", afterStop: "ask", needsYes: "transcribe" },
    "clip.titles": { lane: "wait", afterStop: "again" },
    "clip.notes": { lane: "wait", afterStop: "again" },
    // A service that is paid works beside this Mac. An order that was sent goes on by itself (resumeStudioOrders); one that
    // was not sent yet costs something, so it needs a new click.
    "studio.part": {
        lane: ({ params }) => (params.beside === true ? "wait" : "heavy"),
        afterStop: (params) => (params.costs === true ? "ask" : "again"),
    },
    // His yes to lose what he changed by hand counts for the edit that he saw then.
    "studio.build": { lane: "heavy", afterStop: (params) => (params.confirmed === true ? "ask" : "again") },
    // They wait for the model and load pages; what is done is saved, so a restart goes on.
    "studio.write": { lane: "wait", afterStop: "again" },
    "studio.judge": { lane: "wait", afterStop: "again" },
    // It waits for the network and not for this Mac's one heavy job. A file that is there is not loaded twice.
    "voice.load": { lane: "net", afterStop: "again" },
    // It works this Mac for minutes. His consent and the path of the recording live in this process only, so a restart
    // is no click and nothing goes on by itself.
    "voice.learn": { lane: "heavy", afterStop: "ask" },
    // His yes to lose something of the whole counts for the edit that he saw then.
    "compilation.build": { lane: "heavy", afterStop: (params) => (params.confirmed === true ? "ask" : "again") },
    "compilation.export": { lane: "heavy", afterStop: (params) => (params.confirmed === true ? "ask" : "again") },
    "publisher.connect": { lane: "wait", afterStop: "ask" },
    "post.start": { lane: "wait", afterStop: "ask" },
    // It names a clip and a site and nothing else: what goes out stands in the approved record of the post.
    "post.due": { lane: "wait", afterStop: "again", triesOffline: true },
};

/** What a job asks for. `site` is where its recording comes from, when that is known. */
export function askOf(saved: SavedJob, site: string | null = null): Ask {
    const { lane, needsYes, holdsNoLane, triesOffline } = JOB_RULES[saved.job.kind];
    return { saved, lane: typeof lane === "string" ? lane : lane(saved, site), needsYes, holdsNoLane, triesOffline };
}

/** The jobs that send a post: his click, and the clock. */
export const POST_JOBS: ReadonlySet<JobKind> = new Set(["post.start", "post.due"]);

/** All that the clock may write into a job: which post. The plan, the text and the approval stay in the record of the post. */
export const postDueParams = z.object({ clipId: z.string(), platform: z.enum(CLIP_PLATFORMS) }).strict();

/**
 * What becomes of a job whose service ended. A person clicked once, for one try: a restart is no click, so a post, a
 * login and a transcription never start again by themselves.
 */
export function afterStopOf({ job, params }: { job: Pick<Job, "kind">; params: SavedJob["params"] }): AfterStop {
    const { afterStop } = JOB_RULES[job.kind];
    return typeof afterStop === "string" ? afterStop : afterStop(params);
}

/**
 * A file in jobs/ is no way to click. What needs one runs only in the service that got the call; "mine" holds those ids,
 * in memory. The clock's own job may stand in a file, because it can say only which post is due.
 */
export function mayRun(saved: SavedJob, mine: ReadonlySet<string>): boolean {
    return saved.job.kind === "post.due"
        ? postDueParams.safeParse(saved.params).success
        : afterStopOf(saved) !== "ask" || mine.has(saved.job.id);
}

/** An open job with the same key is the same job. */
export const keyOf = ({ kind, target }: Pick<Job, "kind" | "target">) =>
    [kind, target.clipId ?? "", target.vodId ?? "", target.url ?? ""].join(" ");

/** The export after Keep starts so long after his last touch of the clip. The page "Text to post" asks for it with first. */
export const QUIET_MS = 2 * 60_000;
export const exportAfterKeep = (clipId: string, by: Actor, now: number): JobRequest => ({
    kind: "clip.export",
    // The same key as an export that he asks for, so his click makes this one his and there are never two.
    key: keyOf({ kind: "clip.export", target: { clipId } }),
    label: "Export",
    target: { clipId },
    params: { clipId },
    by,
    idle: true,
    notBefore: new Date(now + QUIET_MS).toISOString(),
});

/**
 * What each step of a run needs. A cut from YouTube is encoded again, so it is heavy; Kick and Twitch are copied. The chat
 * is about one request a second for an hour: in the lane "net" two of them would block every download.
 */
export const stepLane = (step: PrepareStep, site: string): Lane => {
    // The movie of a clip that a person added is there already, so nothing is found and nothing is loaded.
    const isThere = site === "clip" && ["resolve", "find", "choose", "cut"].includes(step);

    if (step === "titles" || step === "chat" || isThere) {
        return "wait";
    }

    return step === "resolve" || (step === "cut" && site !== "youtube") ? "net" : "heavy";
};

/** For "clips tick": a start of the service is worth it when a job can go on now. */
export function hasWork(all: readonly SavedJob[], mac: MacNow): boolean {
    const asks = all.filter(({ job }) => job.state === "queued").map((saved) => askOf(saved));
    return nextTurns(asks, { heavy: 0, net: 0, wait: 0 }, mac, all).start.length > 0;
}
