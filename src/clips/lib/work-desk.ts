import { agentHere } from "@genesiscz/utils/cli/person";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { readLiveServiceEntry } from "@genesiscz/utils/rpc/service-entry";
import { RpcSocketClient } from "@genesiscz/utils/rpc/socket-client";
import { setPaused } from "./auto";
import type { Actor } from "./decision";
import { clipsDir } from "./paths";
import type { Work } from "./service/areas/job/protocol";
import { stopPost, TOO_LATE_TO_STOP } from "./service/areas/post-plan/handlers";
import { isOpen, JobStore } from "./service/job-store";
import { workLine, workRows } from "./service/job-work";
import { JobQueue } from "./service/jobs";
import { readMacNow } from "./service/mac-now";
import type { Job } from "./service/protocol";
import { clipsServiceDir, launchClipsService } from "./service/service";

/** What the queue does, for a command and for an agent. The service answers when it runs; else the files do. */

type Row = Pick<ReturnType<typeof workRows>[number], "job" | "by" | "step" | "detail" | "waits" | "stuck">;
interface Answer {
    paused: boolean;
    stopping: boolean;
    rows: Row[];
    beside: string[];
}

export interface WorkItem {
    /** For stop(id). */
    id: string;
    what: string;
    /** "person", "claude", "the app". */
    by: string;
    /** What it does now, or why it waits. */
    say: string;
    /** 0..1 of what runs, when something measures it. */
    share?: number;
}

export interface WorkNow {
    /** The line at the foot of the window. */
    say: string;
    /** Somebody pressed "Stop all". Only the person can press Go on. */
    paused: boolean;
    running: WorkItem[];
    waiting: WorkItem[];
    /** What works beside the jobs, for a page or by itself. */
    beside: string[];
    ended: Array<WorkItem & { state: Job["state"] }>;
}

export const GO_ON_IS_HIS = `Go on is the word of the person: it lets out the posts and the loads that he stopped. He presses it in the Clips window, or runs: ${toolCommand("clips go-on")}`;

async function withService<T>(work: (client: RpcSocketClient) => Promise<T>): Promise<T | null> {
    const entry = readLiveServiceEntry(clipsServiceDir());

    if (!entry) {
        return null;
    }

    const client = await RpcSocketClient.connect({
        socket: entry.socket,
        logScope: "clips-work",
        label: "clips service",
    });

    try {
        return await work(client);
    } finally {
        client.close();
    }
}

/** The queue as its files say it. It is not opened, so nothing starts here and nothing is put right. */
async function deskOfFiles(): Promise<JobQueue> {
    const desk = new JobQueue({ store: new JobStore(clipsDir("jobs")), mac: () => readMacNow() });
    await desk.lookOnly();
    return desk;
}

const nameOf = ({ kind, name }: Actor) => (kind === "app" ? "the app" : (name ?? kind));

const SOON = "It starts as soon as the app looks at its work again.";

function itemOf({ job, by, step, waits, stuck }: Row): WorkItem {
    const now = step ? `${step.text}${step.of > 0 ? ` (${step.at} of ${step.of})` : ""}` : job.message;
    const say = job.state === "running" ? (stuck ?? now ?? "It runs.") : (waits?.say ?? job.message ?? SOON);
    return {
        ...{ id: job.id, what: job.label, by: nameOf(by), say },
        ...(job.state === "running" && job.progress !== null ? { share: job.progress } : {}),
    };
}

function shown({ paused, rows, beside }: Answer, line: Work): WorkNow {
    const of = (state: Job["state"]) => rows.filter(({ job }) => job.state === state).map(itemOf);
    return {
        ...{ say: line.say, paused, beside },
        ...{ running: of("running"), waiting: of("queued") },
        ended: rows
            .filter((row) => !isOpen(row))
            .map((row) => ({ ...itemOf(row), say: row.job.message ?? row.detail ?? "Done.", state: row.job.state })),
    };
}

export async function workNow(): Promise<WorkNow> {
    const live = await withService(async (client) => ({
        list: await client.call<Answer>("work.list", {}),
        line: await client.call<Work>("work.get", {}),
    }));

    if (live) {
        return shown(live.list, live.line);
    }

    const desk = await deskOfFiles();
    const line = workLine(desk);
    return shown({ paused: line.paused, stopping: false, rows: workRows(desk), beside: [] }, line);
}

/** "Stop all" from outside of the window. Everybody may press it, and only the person lifts it. */
export async function stopAllWork(): Promise<{ say: string }> {
    const live = await withService((client) => client.call<Work>("queue.pause", { paused: true }));

    if (live) {
        return { say: live.say };
    }

    // Commands and agents that work in programs of their own look at the settings twice a second (work-here.ts).
    const isKept = await setPaused(true);
    const line = workLine(await deskOfFiles());
    return { say: isKept ? line.say : `${line.say} The disk is full, so nothing could be written down.` };
}

/** Stops one job, as its Stop in the window does. */
export async function stopOneJob(id: string): Promise<WorkItem> {
    const live = await withService(async (client) => {
        await client.call("job.cancel", { jobId: id });
        return client.call<Answer>("work.list", {});
    });
    const store = new JobStore(clipsDir("jobs"));

    // No service runs, so this writes the file itself, and by the same rule: a post that may be out is not "cancelled".
    const left = live ? null : store.read(id);

    if (left && isOpen(left)) {
        if (!stopPost(left.job)) {
            throw new Error(TOO_LATE_TO_STOP);
        }

        store.change(id, ({ job }) => ({
            job: { ...job, state: "cancelled", progress: null, message: "Cancelled before it started" },
        }));
    }

    const row =
        live?.rows.find(({ job }) => job.id === id) ?? workRows(await deskOfFiles()).find(({ job }) => job.id === id);

    if (!row) {
        throw new Error(`No job ${id}. "${toolCommand("clips work")}" lists them.`);
    }

    return itemOf(row);
}

/** Go on. The service looks at who calls (confirmed.ts), so this is no way around the person. */
export async function goOnWithWork(): Promise<{ say: string }> {
    if (agentHere() !== null) {
        throw new Error(GO_ON_IS_HIS);
    }

    const launch = await launchClipsService();

    if (launch.status === "failed") {
        throw new Error(launch.reason);
    }

    const line = await withService((client) => client.call<Work>("queue.pause", { paused: false }));
    logger.info({ line }, "[clips] go on, from a terminal");
    return { say: line?.say ?? "The work goes on." };
}
