import { logger } from "@genesiscz/utils/logger";
import { type Auto, readAuto } from "./auto";
import { listClips } from "./clip";
import { decisionOf } from "./clip-decision";
import { removeOldMovies } from "./old-movies";
import { clipsDir } from "./paths";
import { migrateDaily } from "./prepare/daily";
import { readPrepareFile } from "./prepare/state";
import { readProfile } from "./profiles";
import type { Recording } from "./recording";
import { streamName } from "./service/job-names";
import { hasWork } from "./service/job-rules";
import { isOpen, JobStore, type SavedJob } from "./service/job-store";
import type { MacNow } from "./service/queue-rules";
import { profilesDir } from "./settings";
import { watchedStreamers } from "./streamer-memory";
import { planRecording, type RecordingPlan, type Watch } from "./watch";
import { isRecent, lookAtStreamer, type SiteDeps } from "./watch-look";

const { log } = logger.scoped("clips-tick");

export interface TickDeps {
    sites: SiteDeps;
    mac(): Promise<MacNow>;
    /** Starts the service when it does not run; false when it cannot start. */
    start(): Promise<boolean>;
    arm(): Promise<void>;
    disarm(): Promise<void>;
    /** Reads the views of the posts that are due. It never throws. */
    views(signal: AbortSignal): Promise<void>;
    /** Removes the old movies and answers their clips. A test has its own, which asks no site. */
    clean?(signal?: AbortSignal): Promise<string[]>;
}

/** One recording and what the clock does with it. */
export interface TickRow {
    streamer: string;
    recordingId: string | null;
    title: string;
    does: RecordingPlan["does"];
    count: number;
    why: string;
    /** new: a job was added now. waits: one stands in the line. done: it was made before, or somebody stopped it. */
    state: "new" | "waits" | "done" | "nothing";
}

export interface TickAnswer {
    rows: TickRow[];
    /** Why nobody looked at the sites, or null. */
    held: string | null;
    /** Work on this Mac can go on now, so the service was started. */
    started: boolean;
    /** The clips whose old movie was removed at this look. */
    removed: string[];
}

/** The run of the clock ends after ten minutes, so the views take no more than half of them. */
const VIEWS_MS = 5 * 60_000;

export const isForbidden = (verdict: string | null) => verdict === "forbidden";

async function verdictOf(streamer: string): Promise<string | null> {
    const dir = await profilesDir();

    try {
        return dir ? (readProfile(dir, streamer)?.verdict ?? null) : null;
    } catch (error) {
        log.warn({ error, streamer }, "a profile does not read, so nothing is made by itself");
        return "forbidden";
    }
}

/** The clips of a streamer that nobody kept or dropped yet. */
export function undecidedOf(streamer: string): number {
    return listClips().filter((clip) => clip.streamer === streamer && decisionOf(clip) === null).length;
}

const keyOf = (url: string) => `prepare ${url}`;

/** Whether the work of a plan was done or asked for. A run that failed or that a person stopped is not begun again. */
function stateOf(recording: Recording, plan: RecordingPlan, jobs: readonly SavedJob[]): TickRow["state"] {
    if (plan.does === "nothing") {
        return "nothing";
    }

    const job = jobs.find((saved) => saved.key === keyOf(recording.url));
    const file = readPrepareFile(recording.id);

    if (job && isOpen(job)) {
        return "waits";
    }

    const isMade = file && (file.clips.length > 0 || file.asked.count >= plan.count);
    return job || isMade ? "done" : "new";
}

function addJob(store: JobStore, { url, id, goesAt }: Recording, plan: RecordingPlan, streamer: string): void {
    store.add({
        kind: "prepare",
        key: keyOf(url),
        label: `${plan.does === "prepare" ? "Clips" : "Moments"} of ${streamName(id)}`,
        target: { url, vodId: id },
        // The chat is loaded first: an hour later the choice is a better one, and at night nobody waits for it.
        params: { request: { source: url, count: plan.count, waitsForChat: true } },
        by: { kind: "app", name: `watch ${streamer}`, session: null },
        dueAt: goesAt?.at ?? null,
    });
}

async function planOf(
    { slug, watch }: { slug: string; watch: Watch },
    recordings: readonly Recording[],
    auto: Auto
): Promise<Array<{ recording: Recording; plan: RecordingPlan }>> {
    const newest = recordings.find(
        (row) => !row.live && !row.goneAt && row.access !== "subscribers" && isRecent(row, Date.now())
    );
    const verdict = await verdictOf(slug);
    let waiting = undecidedOf(slug);
    return recordings.map((recording) => {
        const isNewest = recording === newest;
        const plan = planRecording({
            ...{ recording, watch, isNewest, isForbidden: isForbidden(verdict), waiting, auto },
        });
        // What is made for one recording counts for the next one.
        waiting += plan.count;
        return { recording, plan };
    });
}

/**
 * The clock of the clips, every 15 minutes: it writes down which recordings there are, adds the work that a person chose
 * for each streamer, and starts the service when something can go on now. It makes nothing itself. `dry` only answers.
 */
export async function tick({
    deps,
    dry = false,
    signal,
}: {
    deps: TickDeps;
    dry?: boolean;
    signal?: AbortSignal;
}): Promise<TickAnswer> {
    if (!dry) {
        await migrateDaily(deps.arm);
    }

    const [auto, mac] = [await readAuto(), await deps.mac()];
    const store = new JobStore(clipsDir("jobs"));
    const watched = watchedStreamers();
    const held = auto.paused ? "You stopped all work." : mac.offline ? "There is no network." : null;
    const rows: TickRow[] = [];

    for (const streamer of held ? [] : watched) {
        const { slug } = streamer;
        const look = await lookAtStreamer(slug, deps.sites, { saves: !dry, signal });
        const nobody = { streamer: slug, recordingId: null, does: "nothing", count: 0, state: "nothing" } as const;

        if (look.recordings.length === 0) {
            rows.push({ ...nobody, title: slug, why: look.failed ?? "No recording is there." });
            continue;
        }

        for (const { recording, plan } of await planOf(streamer, look.recordings, auto)) {
            const state = stateOf(recording, plan, store.list());
            rows.push({ streamer: slug, recordingId: recording.id, title: recording.title, ...plan, state });

            if (dry) {
                continue;
            }

            if (state === "new") {
                addJob(store, recording, plan, slug);
            }

            if (recording.live && streamer.watch.after !== "nothing" && recording.access !== "subscribers") {
                deps.sites.recordChat(recording.url);
            }
        }
    }

    if (!dry && !held) {
        await deps.views(AbortSignal.any([AbortSignal.timeout(VIEWS_MS), ...(signal ? [signal] : [])]));
    }

    const clean = deps.clean ?? ((stop?: AbortSignal) => removeOldMovies({ signal: stop }));
    const removed = dry
        ? []
        : await clean(signal).catch((error) => {
              log.warn({ error }, "old movies were not removed");
              return [];
          });

    const jobs = store.list();
    const started = !dry && hasWork(jobs, mac) ? await deps.start() : false;

    if (!dry && watched.length === 0 && !jobs.some(isOpen)) {
        await deps.disarm();
    }

    log.info({ dry, held, started, added: rows.filter(({ state }) => state === "new").length }, "the clock looked");
    return { rows, held, started, removed };
}
