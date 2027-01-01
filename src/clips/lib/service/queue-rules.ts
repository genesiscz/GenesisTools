import { waitsForRoom } from "../disk-full";
import type { Wait } from "./areas/job/protocol";
import type { SavedJob } from "./job-store";

/** heavy: one at a time on this Mac. net: a download, two at a time. wait: it only waits for a person, a site or an account. */
export const LANES = { heavy: 1, net: 2, wait: 8 } as const;
export type Lane = keyof typeof LANES;

/** Read once for a look at the queue. The rules below only compare, so the window, the clock and a test ask the same. */
export interface MacNow {
    at: number;
    /** Inside the hours of automatic work, or nobody is at the Mac. */
    isQuiet: boolean;
    paused: boolean;
    offline: boolean;
    /** The sentence of the power gate "job.clips-heavy", or null. */
    power: string | null;
    /** Too little power for the app's own work and its loads, in words, or null. */
    battery: string | null;
    /** Other programs work, or the Mac is hot; in words, or null. */
    busy: string | null;
    freeMb: number;
    keepFreeMb: number;
    /** Another program holds the heavy lock: "Meetings separates voices". */
    program: string | null;
}

/** A job that wants a lane: a queued one, or a run of prepare before its next step. */
export interface Ask {
    saved: SavedJob;
    lane: Lane;
    /** The yes that its kind needs (JOB_RULES). Without it the job never starts. */
    needsYes?: "transcribe" | "spend";
    /** A run that asks for a lane before each of its steps holds none itself. */
    holdsNoLane?: true;
    /** It starts without a network too (JOB_RULES). */
    triesOffline?: true;
}

/** The app's own job is stopped after so long without a move. A person's job only says that nothing moves. */
const STUCK_MS = 30 * 60_000;
export const isStuck = ({ job, by, movedAt }: SavedJob, at: number) =>
    job.state === "running" && by.kind === "app" && movedAt !== null && at - Date.parse(movedAt) > STUCK_MS;

export const STOPPED_IN_THE_MIDDLE = "You stopped it. It goes on from here when you press Go on.";
const PERSON_FLOOR_MB = 1_000;
const RANK = { person: 1, agent: 1, app: 2 } as const;
const IDLE = 3;
const rankOf = ({ first, idle, by }: SavedJob) => (first ? 0 : idle ? IDLE : RANK[by.kind]);

/** A person waits for it: he put it first, or he or an agent asked for it and it is not one that nobody waits for. */
export const isAwaited = ({ first, idle, by }: SavedJob) => first || (!idle && by.kind !== "app");

/** After so many times a job that nobody waits for stays, so that it ends some time. */
const MOST_STEPS_BACK = 2;

/** The running job that makes room for one that a person waits for, or null. The app's own work never pushes one out. */
export function makesRoom(
    waiting: readonly Ask[],
    waits: ReadonlyMap<string, Wait>,
    running: readonly Ask[]
): Ask | null {
    const wanted = waiting.filter(({ saved }) => isAwaited(saved) && waits.get(saved.job.id)?.code === "turn");
    return (
        running.find(
            ({ saved, lane }) =>
                saved.idle && saved.stepsBack < MOST_STEPS_BACK && wanted.some((ask) => ask.lane === lane)
        ) ?? null
    );
}

/** One "too many requests" holds every job of that account, and it is saved with the job that heard it. */
function accountHold(account: string | null, jobs: readonly SavedJob[], at: number): Wait | null {
    const held = jobs.find(
        (other) => other.account === account && other.held?.until && Date.parse(other.held.until) > at
    );
    return account ? (held?.held ?? null) : null;
}

/** 14.9 and never 15: "15 GB are free, and it leaves 15 GB free" is no reason to wait. */
const gigabytes = (megabytes: number) => `${Math.floor(megabytes / 100) / 10} GB`;

function leavesRoom({ needsMb }: SavedJob, { freeMb, keepFreeMb }: MacNow): string {
    const needs = needsMb > 0 ? ` It needs ${gigabytes(needsMb)}.` : "";
    return `${gigabytes(freeMb)} of your disk are free, and the app keeps ${gigabytes(keepFreeMb)} free when it works by itself.${needs}`;
}

export function heldBy(
    { saved, lane, needsYes, triesOffline }: Ask,
    mac: MacNow,
    all: readonly SavedJob[]
): Wait | null {
    const byApp = saved.by.kind === "app" && !saved.first;
    const wait = (code: Wait["code"], say: string, until: string | null = null): Wait => ({ code, say, until });

    if (needsYes && saved.yes?.to !== needsYes) {
        return wait("person", "It waits for your yes.");
    }

    if (mac.paused) {
        return wait(
            "paused",
            saved.startedAt
                ? STOPPED_IN_THE_MIDDLE
                : "It waits, because you stopped all work. It starts when you press Go on."
        );
    }

    if (mac.offline && lane !== "heavy" && !triesOffline) {
        return wait("offline", "There is no network. It goes on by itself.");
    }

    if (saved.notBefore && Date.parse(saved.notBefore) > mac.at) {
        return wait("time", "It has its time.", saved.notBefore);
    }

    const own = saved.held?.until && Date.parse(saved.held.until) > mac.at ? saved.held : null;
    const held = own ?? accountHold(saved.account, all, mac.at);

    if (held) {
        return held;
    }

    if (mac.freeMb - saved.needsMb < (byApp ? mac.keepFreeMb : PERSON_FLOOR_MB)) {
        return wait("disk", byApp ? leavesRoom(saved, mac) : waitsForRoom(saved.job.label));
    }

    // Loads cost power too. Only the chat goes on: it asks for a page a second.
    if (byApp && lane !== "wait" && mac.battery) {
        return wait("power", mac.battery);
    }

    if (lane !== "heavy") {
        return null;
    }

    if (byApp && !mac.isQuiet) {
        return wait("hours", "It waits for the night, or until you leave the Mac.");
    }

    if (byApp && (mac.power ?? mac.busy)) {
        return wait("power", mac.power ?? mac.busy ?? "");
    }

    return mac.program ? wait("program", mac.program) : null;
}

/** Who starts now, and why every other one waits. Computed at each look and saved nowhere. */
export function nextTurns(
    asks: readonly Ask[],
    taken: Readonly<Record<Lane, number>>,
    mac: MacNow,
    all: readonly SavedJob[]
): { start: Ask[]; waits: Map<string, Wait> } {
    const used = { ...taken };
    const start: Ask[] = [];
    const waits = new Map<string, Wait>();
    const busy = new Set(all.flatMap(({ job, account }) => (job.state === "running" && account ? [account] : [])));
    const order = [...asks].sort(
        ({ saved: a }, { saved: b }) =>
            rankOf(a) - rankOf(b) ||
            (a.dueAt ?? "9").localeCompare(b.dueAt ?? "9") ||
            a.job.createdAt.localeCompare(b.job.createdAt)
    );

    for (const ask of order) {
        const { job, account } = ask.saved;
        const isFull =
            (!ask.holdsNoLane && used[ask.lane] >= LANES[ask.lane]) ||
            (job.state === "queued" && account !== null && busy.has(account));
        const held =
            heldBy(ask, mac, all) ??
            (isFull ? { code: "turn" as const, say: "It waits for its turn.", until: null } : null);

        if (held) {
            waits.set(job.id, held);
            continue;
        }

        used[ask.lane] += ask.holdsNoLane ? 0 : 1;
        start.push(ask);

        if (account) {
            busy.add(account);
        }
    }

    return { start, waits };
}

/** "Nothing moved for 9 minutes." for a person's job. The app's own is stopped by itself (`isStuck`). */
const STILL_MS = 5 * 60_000;

export function stillFor({ job, movedAt, startedAt }: SavedJob, at: number): string | null {
    const since = Date.parse(movedAt ?? startedAt ?? "");
    const still = at - since;
    return job.state === "running" && still >= STILL_MS
        ? `Nothing moved for ${Math.floor(still / 60_000)} minutes.`
        : null;
}
