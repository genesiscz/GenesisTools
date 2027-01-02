import { mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { buildPidRecord, classifyPidRecord, type PidRecord } from "@genesiscz/utils/process/pidfile";
import { readProcess } from "@genesiscz/utils/process/processes";
import { atomicWriteFileSync, isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import { type JobOutcome, outcomeOfStatus } from "./job-run";
import type { JobClass } from "./kinds";
import type { PoolState } from "./policy";
import type { Ask } from "./turns";

/**
 * One file for each job that waits or runs. Only its owner writes it. The owner is the process that becomes the
 * command, so a job ends when its process ends: no release to forget, no server that must stay alive.
 * A reader of another version needs only these fields; new fields are optional, and these never change their meaning.
 */
export interface Ticket extends Ask {
    v: 1;
    kind: string;
    class: JobClass;
    /** What the job could use: the number of its row, or of its caller. `cores` is what it counts with. */
    wanted: number;
    /** Without a command line: the shim becomes the program, and only pid and start time survive that. */
    owner: PidRecord;
    startedAt: number | null;
    /** Time in line for its key, summed up from the waiter's own looks, so a Mac that sleeps does not add hours. */
    waitedMs: number;
    /** The last look of the waiter. */
    seenAt: number;
    session: string;
    folder: string;
    /** The first words, for the list: never the whole line, which can hold a secret. */
    shown: string;
    mode: string | null;
    /** Whose work it is, and the state in which it got its turn. Absent in a ticket of older code. */
    project?: string | null;
    part?: string | null;
    state?: PoolState;
}

/** A waiter that has not looked for so long is asleep and does not hold the line. */
const ASLEEP_MS = 30_000;
/** A job counts its cores for so long: what runs longer is a forgotten server. The longest of 3,825 took 25 minutes. */
const CORES_MS = 45 * 60_000;
/** A key ends with its job or after the longest time that an app test may run. The tool's own lock stays. */
const KEY_MS = 60 * 60_000;

/** The owner of a ticket as a record. The command is left out: `exec` changes it. */
export function ownerRecord(pid: number): PidRecord {
    return { ...buildPidRecord(pid), command: null };
}

/** Whether the process is gone, also when it ended and nobody collected it yet. */
export function hasEnded(owner: PidRecord): boolean {
    const entry = readProcess(owner.pid);
    return !entry || entry.zombie || !["live", "unverified"].includes(classifyPidRecord(owner).status);
}

export function writeTicket(ticket: Ticket, dir: string): void {
    mkdirSync(dir, { recursive: true });
    atomicWriteFileSync(ticketFile(ticket.id, dir), SafeJSON.stringify(ticket));
}

export const ticketFile = (id: string, dir: string): string => join(dir, `${id}.json`);
/** Where the watcher of a job writes its end: `<epoch ms> <wait status>`. */
export const endFile = (id: string, dir: string): string => join(dir, `${id}.end`);

/** The end of a job as its watcher saw it, or null: no watcher, or it has not written yet. */
export function readEnd(id: string, dir: string): { at: number; outcome: JobOutcome } | null {
    try {
        const [, at, status] = /^(\d{13}) (\d+)\n$/.exec(readFileSync(endFile(id, dir), "utf8")) ?? [];
        return at ? { at: Number(at), outcome: outcomeOfStatus(Number(status)) } : null;
    } catch (error) {
        if (!isMissingFileError(error)) {
            logger.debug({ error, id }, "pool: the end of a job could not be read");
        }

        return null;
    }
}

export function dropTicket(id: string, dir: string): void {
    for (const path of [ticketFile(id, dir), endFile(id, dir)]) {
        try {
            unlinkSync(path);
        } catch (error) {
            if (!isMissingFileError(error)) {
                logger.debug({ error, id }, "pool: a ticket could not be removed");
            }
        }
    }
}

function isTicket(value: unknown): value is Ticket {
    return (
        typeof value === "object" &&
        value !== null &&
        "owner" in value &&
        typeof value.owner === "object" &&
        value.owner !== null &&
        "pid" in value.owner &&
        typeof value.owner.pid === "number" &&
        "cores" in value &&
        typeof value.cores === "number" &&
        "askedAt" in value &&
        typeof value.askedAt === "number"
    );
}

function readTicket(path: string): Ticket | null {
    try {
        const value: unknown = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });
        return isTicket(value) ? value : null;
    } catch (error) {
        logger.debug({ error, path }, "pool: a ticket could not be read");
        return null;
    }
}

/** What a running job still counts with, by its age. */
export function countedNow(ticket: Ticket, now: number): Ticket {
    const age = now - (ticket.startedAt ?? now);
    return { ...ticket, cores: age < CORES_MS ? ticket.cores : 0, key: age < KEY_MS ? ticket.key : null };
}

export interface Line {
    waiting: Ticket[];
    running: Ticket[];
    /** Tickets whose process is gone: they ran, or they gave up while they waited. */
    ended: Ticket[];
    gaveUp: Ticket[];
    /** Files that hold no ticket. */
    broken: string[];
}

/** Reads every ticket and changes nothing. */
export function readLine(now: number, dir: string): Line {
    const line: Line = { waiting: [], running: [], ended: [], gaveUp: [], broken: [] };
    let names: string[];

    try {
        names = readdirSync(dir).filter((name) => name.endsWith(".json"));
    } catch (error) {
        if (!isMissingFileError(error)) {
            throw error;
        }

        return line;
    }

    for (const name of names.sort()) {
        const ticket = readTicket(join(dir, name));

        if (!ticket) {
            line.broken.push(name.slice(0, -".json".length));
        } else if (hasEnded(ticket.owner)) {
            (ticket.startedAt === null ? line.gaveUp : line.ended).push(ticket);
        } else if (ticket.startedAt !== null) {
            line.running.push(countedNow(ticket, now));
        } else if (now - ticket.seenAt < ASLEEP_MS) {
            line.waiting.push(ticket);
        }
    }

    return line;
}

/** The job that a parent of this process owns: `GT_POOL_JOB` was lost on the way (`env -i`, `sudo`). */
export function jobAbove(pid: number, running: readonly Ticket[]): Ticket | null {
    const owners = new Map(running.map((ticket) => [ticket.owner.pid, ticket]));
    let at = readProcess(pid)?.ppid ?? 0;

    for (let steps = 0; at > 1 && steps < 40; steps++) {
        const job = owners.get(at);

        if (job) {
            return job;
        }

        at = readProcess(at)?.ppid ?? 0;
    }

    return null;
}
