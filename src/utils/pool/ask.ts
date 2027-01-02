import { resolve } from "node:path";
import { formatDuration } from "@genesiscz/utils/format";
import { poolCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import { logger } from "@genesiscz/utils/logger";
import { metrics } from "@genesiscz/utils/metrics";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { type JobPlace, POOL_METRICS_PROJECT, recordJobRun } from "./job-run";
import type { JobClass, KindRow } from "./kinds";
import type { PoolState } from "./policy";
import type { RoomNow } from "./room";
import { isSwitchedOff, ticketsDir } from "./state";
import {
    dropTicket,
    hasEnded,
    jobAbove,
    type Line,
    ownerRecord,
    readEnd,
    readLine,
    type Ticket,
    writeTicket,
} from "./tickets";
import { classIn, FEWEST, isFeltIn, roomBeside, turnOf } from "./turns";

export interface TurnRequest {
    kind: string;
    row: KindRow;
    /** The number of workers that the caller wrote itself, or "its own" when nobody may add one. */
    callers: number | "its own" | null;
    /** The process that becomes the command, or this process for work inside it. */
    ownerPid: number;
    /** The folder that a key of a folder stands for. */
    folder: string;
    /** Whose work it is, for the metrics. */
    place: JobPlace;
    session: string;
    shown: string;
    /** `tools pool skip`: the user wants exact numbers from this run. */
    exact?: boolean;
}

export interface Grant {
    id: string;
    class: JobClass;
    /** The number of workers to pass on, or null: the program keeps its own. */
    cores: number | null;
    waitedMs: number;
}

export interface AskDeps {
    state: Exclude<PoolState, "off">;
    readRoom(): Promise<RoomNow>;
    say(line: string): void;
    signal?: AbortSignal;
    dir?: string;
    /** Starts who steps this job back when the person returns (`startStepBack`). Called with the ticket written. */
    watchStepBack?(): void;
}

const LOOK_MS = 1_000;
/** The end of the job in front is one kernel read away, so a waiter sees it at once and looks again. */
const WATCH_MS = 200;
const SAY_AFTER_MS = 2_000;
/** Two jobs of one process that ask in the same millisecond need two tickets. */
let asked = 0;
/** Several jobs can stand behind one key. After this the command runs without a turn, into the tool's own lock. */
const LONGEST_WAIT_MS = 3 * 60 * 60_000;
const LOCK_MS = 10_000;

const shownJob = (job: Ticket | undefined): string => (job ? `${job.shown} (process ${job.owner.pid})` : "another job");

function keyOf({ row, folder }: TurnRequest): string | null {
    if (!row.key) {
        return null;
    }

    return row.key.of === "mac" ? `"${row.key.name}" of this Mac` : `"${row.key.name}" in ${resolve(folder)}`;
}

/**
 * Waits for the key, if the job has one, and writes the turn down. Nothing waits for cores. A fault of the pool never
 * reaches the caller: it gets null and runs the command as before. A job inside this process drops its ticket itself
 * (`dropTicket`); for a command the end of its process is enough.
 */
export async function waitForTurn(request: TurnRequest, deps: AskDeps): Promise<Grant | null> {
    const dir = deps.dir ?? ticketsDir();
    const { row, kind } = request;
    const askedAt = Date.now();
    asked += 1;
    const id = `${String(askedAt).padStart(15, "0")}-${String(asked).padStart(6, "0")}-${request.ownerPid}`;
    const wanted = typeof request.callers === "number" ? request.callers : row.cores;
    const ticket: Ticket = {
        v: 1,
        id,
        kind,
        class: row.class,
        cores: wanted,
        wanted,
        sized: row.workers !== undefined && request.callers === null,
        felt: row.class === "normal",
        key: keyOf(request),
        askedAt,
        waitedMs: 0,
        owner: ownerRecord(request.ownerPid),
        startedAt: null,
        seenAt: askedAt,
        session: request.session,
        folder: request.folder,
        shown: request.shown,
        mode: null,
        ...request.place,
        state: deps.state,
        ...(row.class === "utility" ? { stepsBack: true } : {}),
        ...(request.exact ? { exact: true } : {}),
    };
    let hasSaid = false;

    /** One look, under the lock: jobs that start together see each other. */
    const look = async (): Promise<Grant | { behind: Ticket | undefined }> => {
        const { mode, room: whole } = await deps.readRoom();
        return await withFileLock(
            `${dir}.lock`,
            async () => {
                const at = Date.now();
                // A step is never longer than three looks: more than that was the sleep of the Mac.
                ticket.waitedMs += Math.min(at - ticket.seenAt, 3 * LOOK_MS);
                ticket.seenAt = at;
                ticket.class = classIn(row.class, whole);
                ticket.felt = ticket.class === "normal";
                writeTicket(ticket, dir);
                const line = readLine(at, dir);
                settle(line, at, dir);

                if (jobAbove(request.ownerPid, line.running)) {
                    dropTicket(id, dir);
                    return { id, class: ticket.class, cores: null, waitedMs: 0 };
                }

                const beside = line.running.filter((job) => job.id !== id);
                const room = request.exact ? whole : roomBeside(whole, beside);
                const others = beside.map((job) => ({ ...job, felt: isFeltIn(job, room) }));
                ticket.class = classIn(row.class, room);
                ticket.felt = ticket.class === "normal";
                const turn = turnOf(ticket, line.waiting, others, room);

                if ("key" in turn) {
                    const behind = [...line.running, ...line.waiting].find((job) => job.id === turn.by);

                    if (!hasSaid && ticket.waitedMs >= SAY_AFTER_MS) {
                        hasSaid = true;
                        deps.say(
                            `pool: this waits: ${shownJob(behind)} has the turn ${turn.key}. ` +
                                `It starts by itself when that ends; do not start it again. (${poolCommand()}. ` +
                                `The user ordered this run and its numbers must be exact: ${poolCommand()} skip --help)`
                        );
                    }

                    return { behind };
                }

                const isGiven = deps.state === "on" && ticket.sized;
                // A number that nobody passes on is not what the program runs with: the ticket keeps its estimate.
                Object.assign(ticket, { cores: isGiven ? turn.cores : wanted, startedAt: at, mode: mode.name });
                writeTicket(ticket, dir);

                if (ticket.stepsBack && ticket.class === "normal") {
                    deps.watchStepBack?.();
                }

                metrics.record(POOL_METRICS_PROJECT, "pool.ask", ticket.waitedMs, {
                    kind,
                    mode: mode.name,
                    state: deps.state,
                    sized: ticket.sized,
                    wanted,
                    fits: turn.cores,
                });

                if (isGiven && turn.cores < wanted && turn.cores <= FEWEST) {
                    const running = others.filter((job) => job.felt || !ticket.felt);
                    const names = running.map((job) => `${job.shown} (${job.cores})`).join(", ");
                    deps.say(
                        `pool: ${request.shown} runs with ${turn.cores} workers, because others run now: ` +
                            `${names}. (${poolCommand()})`
                    );
                }

                return { id, class: ticket.class, cores: isGiven ? turn.cores : null, waitedMs: ticket.waitedMs };
            },
            LOCK_MS
        );
    };

    try {
        for (;;) {
            // Switched off while it waits: it goes on at once. Its shell was killed: nobody is left to run it.
            if (isSwitchedOff(request.session) || hasEnded(ticket.owner) || ticket.waitedMs > LONGEST_WAIT_MS) {
                dropTicket(id, dir);
                return null;
            }

            const answer = await look();

            if ("class" in answer) {
                if (hasSaid) {
                    deps.say(`pool: started after ${formatDuration(answer.waitedMs)}`);
                }

                return answer;
            }

            await untilNextLook(answer.behind, deps.signal);
        }
    } catch (error) {
        dropTicket(id, dir);

        if (deps.signal?.aborted) {
            throw error;
        }

        logger.warn({ error, kind }, "pool: broken, the command runs without it");
        return null;
    }
}

async function untilNextLook(behind: Ticket | undefined, signal: AbortSignal | undefined): Promise<void> {
    for (let slept = 0; slept < LOOK_MS && !(behind && hasEnded(behind.owner)); slept += WATCH_MS) {
        signal?.throwIfAborted();
        await Bun.sleep(WATCH_MS);
    }
}

/** The watcher writes the end a millisecond after it. Who looks just then gives it this long once. */
const END_MS = 30;

/**
 * Removes the tickets of ended processes and records them. Call it with the lock of the tickets held. The end comes from
 * the watcher of the job. Without one it is the time of this look, at the latest that of the daemon each minute.
 */
export function settle(line: Line, at: number, dir: string): void {
    if (line.ended.some(({ id }) => readEnd(id, dir) === null)) {
        Bun.sleepSync(END_MS);
    }

    for (const job of line.ended) {
        const end = readEnd(job.id, dir);
        recordJobRun({
            kind: job.kind,
            shown: job.shown,
            project: job.project ?? null,
            part: job.part ?? null,
            ms: Math.max(0, (end?.at ?? at) - (job.startedAt ?? at)),
            waitedMs: job.waitedMs,
            outcome: end?.outcome ?? "unknown",
            state: job.state ?? "on",
            mode: job.mode,
            cores: job.cores,
            by: "agent",
        });
    }

    for (const job of line.gaveUp) {
        metrics.record(POOL_METRICS_PROJECT, "pool.gave-up", job.waitedMs, { kind: job.kind });
    }

    for (const id of [...line.ended, ...line.gaveUp].map((job) => job.id).concat(line.broken)) {
        dropTicket(id, dir);
    }
}
