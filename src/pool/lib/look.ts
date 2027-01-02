import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { metrics } from "@genesiscz/utils/metrics";
import {
    agentVariables,
    type BusyJob,
    type BusyProcess,
    busyJobs,
    dropTrials,
    type Felt,
    feltNow,
    kindOf,
    kindsOf,
    POOL_METRICS_PROJECT,
    type PoolState,
    poolDir,
    readLine,
    readPoolConfig,
    readRoom,
    readTrials,
    settle,
    type Ticket,
    ticketsDir,
    withPoolLock,
} from "@genesiscz/utils/pool";
import { classifyCommand } from "@genesiscz/utils/process/classify";
import { listProcesses, readProcess, readProcessEnvKeys, readProcessUsages } from "@genesiscz/utils/process/processes";
import { atomicWriteFileSync, isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { lineOfProcess, shownCommand } from "./command-line";

const SAMPLE_MS = 2_000;
/** What counts as heavy without a turn: more busy cores than this, in a job older than this. */
const HEAVY_CORES = 2;
const HEAVY_AGE_MS = 20_000;
/** A job with a turn or a row is recorded from here on. */
const COUNTED_CORES = 0.3;
const DAY_MS = 24 * 60 * 60_000;
const KEEP_DAYS = 30;

/** What the looks of one day saw of one command or kind. */
interface SeenOnDay {
    times: number;
    cores?: number;
}

export interface Seen {
    /** In the last 30 days, as `cores` of a program is: both are counted again from `days` at each read. */
    times: number;
    lastAt: number;
    /** By the number of the day since 1970. A file of before 2027-01-02 has none: its count stands at `lastAt`. */
    days?: Record<string, SeenOnDay>;
}

export interface MissedProgram extends Seen {
    /** The row that fits it, or null: then a row is missing. */
    kind: string | null;
    cores: number;
}

/** What the looks remember for `tools pool` and `tools pool missed`. */
export interface LookMemory {
    last: { at: number; mode: string; felt: Felt } | null;
    /** By the first words of the command. */
    missed: Record<string, MissedProgram>;
    /** The commands that ran with `GT_POOL=off`, by kind. */
    skipped: Record<string, Seen>;
}

const memoryPath = (): string => poolDir("looks.json");

const dayOf = (at: number): number => Math.floor(at / DAY_MS);

const daysOf = (entry: Seen & { cores?: number }): Record<string, SeenOnDay> =>
    entry.days ?? { [dayOf(entry.lastAt)]: { times: entry.times, cores: entry.cores } };

/** The count, and the most cores, of these days alone. */
function totalOf<T extends Seen & { cores?: number }>(entry: T, days: Record<string, SeenOnDay>): T {
    const seen = Object.values(days);
    const times = seen.reduce((sum, day) => sum + day.times, 0);
    const cores = entry.cores === undefined ? {} : { cores: Math.max(...seen.map((day) => day.cores ?? 0)) };
    return { ...entry, ...cores, times, days };
}

/** Each entry with what the last 30 days saw of it, and none of one that nobody saw in them. It writes nothing. */
function lastMonth<T extends Seen & { cores?: number }>(entries: Record<string, T>, now: number): Record<string, T> {
    return Object.fromEntries(
        Object.entries(entries).flatMap(([name, entry]) => {
            const kept = Object.entries(daysOf(entry)).filter(([day]) => dayOf(now) - Number(day) < KEEP_DAYS);
            return kept.length > 0 ? [[name, totalOf(entry, Object.fromEntries(kept))]] : [];
        })
    );
}

export function readMemory(now = Date.now()): LookMemory {
    const empty: LookMemory = { last: null, missed: {}, skipped: {} };

    try {
        const value: Partial<LookMemory> = SafeJSON.parse(readFileSync(memoryPath(), "utf8"), { strict: true });
        const { last, missed, skipped } = { ...empty, ...value };
        return { last, missed: lastMonth(missed, now), skipped: lastMonth(skipped, now) };
    } catch (error) {
        if (!isMissingFileError(error)) {
            logger.debug({ error }, "pool: the memory of the looks could not be read");
        }

        return empty;
    }
}

export interface JobSeen extends BusyJob {
    kind: string | null;
    shown: string;
}

function isWorkOfAgent(pid: number, variables: readonly string[]): boolean {
    if (Object.keys(readProcessEnvKeys(pid, variables)).length === 0) {
        return false;
    }

    // An agent that another agent started carries its variables too, and it is no job.
    const command = readProcess(pid)?.command;
    return !command || classifyCommand(command)?.kind !== "agent";
}

/** Whether the pool leaves it alone: it runs below a server or a watcher that still lives. */
function isBelowServer(pid: number): boolean {
    const job = readProcessEnvKeys(pid, ["GT_POOL_JOB"]).GT_POOL_JOB;
    return job !== undefined && readProcess(Number(job.split(".")[0])) !== null;
}

/** The busy cores of every job of an agent, over two seconds. */
export async function sampleJobs(running: readonly Ticket[], sampleMs = SAMPLE_MS): Promise<JobSeen[]> {
    const usages = (): Map<number, { cpuTimeMs: number }> =>
        readProcessUsages(listProcesses({ commands: false }).map(({ pid }) => pid));
    const before = usages();
    const start = Date.now();
    await Bun.sleep(sampleMs);
    const rows = listProcesses({ commands: false });
    const after = readProcessUsages(rows.map(({ pid }) => pid));
    const now = Date.now();
    const processes = rows.map((row): BusyProcess => {
        const isNew = row.startMs !== null && row.startMs >= start;
        const used = (after.get(row.pid)?.cpuTimeMs ?? 0) - (isNew ? 0 : (before.get(row.pid)?.cpuTimeMs ?? Infinity));
        return {
            pid: row.pid,
            ppid: row.ppid,
            name: row.name,
            startMs: row.startMs,
            usedMs: Math.max(0, used),
        };
    });
    const variables = agentVariables();
    const agents = new Map<number, boolean>();
    const byId = new Map(running.map((ticket) => [ticket.id, ticket]));
    const kinds = kindsOf(readPoolConfig().policy);
    const jobs = busyJobs({
        processes,
        tickets: new Map(running.map((ticket) => [ticket.owner.pid, ticket.id])),
        isAgents: (pid) => {
            const known = agents.get(pid) ?? isWorkOfAgent(pid, variables);
            agents.set(pid, known);
            return known;
        },
        isAlone: isBelowServer,
        now,
        sampleMs: now - start,
    });

    return jobs.map((job): JobSeen => {
        const ticket = job.ticket ? byId.get(job.ticket) : undefined;

        if (ticket) {
            return { ...job, kind: ticket.kind, shown: ticket.shown };
        }

        const line = lineOfProcess(readProcess(job.pid)?.command ?? "");
        const [program = "", ...args] = line.split(" ");
        return { ...job, kind: kindOf(line, kinds), shown: shownCommand(program, args) || `process ${job.pid}` };
    });
}

/** The entry with one more look at `at`. A name such as `constructor` is no entry until it was seen. */
function seenAgain<T extends Seen & { cores?: number }>(
    entries: Record<string, T>,
    name: string,
    fresh: T,
    at: number
): T {
    const old = Object.hasOwn(entries, name) ? entries[name] : undefined;
    const days = { ...(old ? daysOf(old) : {}) };
    const today = days[dayOf(at)];
    const cores = fresh.cores === undefined ? {} : { cores: Math.max(today?.cores ?? 0, fresh.cores) };
    days[dayOf(at)] = { times: (today?.times ?? 0) + 1, ...cores };
    return totalOf(fresh, days);
}

/** Adds what this look saw, and drops what is older than a month. */
export function remember(
    memory: LookMemory,
    seen: { at: number; jobs: readonly JobSeen[]; skipped: readonly string[] }
): LookMemory {
    const missed = lastMonth(memory.missed, seen.at);
    const skipped = lastMonth(memory.skipped, seen.at);

    for (const job of seen.jobs.filter(isMissed)) {
        const cores = Math.round(job.cores * 10) / 10;
        const fresh = { kind: job.kind, times: 1, cores, lastAt: seen.at };
        missed[job.shown] = seenAgain(missed, job.shown, fresh, seen.at);
    }

    for (const kind of seen.skipped) {
        skipped[kind] = seenAgain(skipped, kind, { times: 1, lastAt: seen.at }, seen.at);
    }

    return { ...memory, missed, skipped };
}

/**
 * Adds a look to the file. The look of the daemon and one by hand can run at once: each adds to what the other wrote.
 * It takes the list of skipped commands with it and answers them. The list is removed only after the file is written,
 * so a write that fails leaves it for the next look.
 */
export async function keepLook(seen: Parameters<typeof remember>[1], last: LookMemory["last"]): Promise<string[]> {
    return await withFileLock(`${memoryPath()}.lock`, async () => {
        const skipped = claimSkipped();
        const all = { ...seen, skipped: [...seen.skipped, ...skipped] };
        const memory = { ...remember(readMemory(seen.at), all), last };
        atomicWriteFileSync(memoryPath(), SafeJSON.stringify(memory));
        dropClaim();
        return skipped;
    });
}

export function isMissed(job: JobSeen): boolean {
    return job.ticket === null && job.cores > HEAVY_CORES && (job.ageMs ?? 0) > HEAVY_AGE_MS;
}

const claimed = (): string => poolDir("skipped.taken");

/**
 * The kinds in the list that the shims write for `GT_POOL=off`. The list is renamed, so the shims start a new one. One
 * that an earlier look left behind is read first. Call it with the lock of the memory held.
 */
function claimSkipped(): string[] {
    try {
        if (!existsSync(claimed())) {
            renameSync(poolDir("skipped"), claimed());
        }

        return readFileSync(claimed(), "utf8").split("\n").filter(Boolean);
    } catch (error) {
        if (!isMissingFileError(error)) {
            logger.debug({ error }, "pool: the list of skipped commands could not be read");
        }

        return [];
    }
}

function dropClaim(): void {
    try {
        unlinkSync(claimed());
    } catch (error) {
        if (!isMissingFileError(error)) {
            logger.warn({ error }, "pool: the taken list of skipped commands stays, and is counted again");
        }
    }
}

/** The state as the metrics name it: `trial` while only some sessions have the pool, so those hours stand apart. */
export const measuredState = (state: PoolState, trials: number): PoolState | "trial" =>
    state === "off" && trials > 0 ? "trial" : state;

export interface LookResult {
    felt: Felt;
    mode: string;
    jobs: JobSeen[];
}

/**
 * One look, once a minute by the daemon: what the person feels (`desk.felt`), the busy cores of each job of an agent
 * (`pool.busy`), and the end of jobs that nobody saw. It works also while the pool is off: these numbers say whether
 * it should go on.
 */
export async function look(): Promise<LookResult> {
    const felt = await feltNow();
    const config = readPoolConfig();
    const { mode } = await readRoom(config);
    mkdirSync(poolDir(), { recursive: true });
    const line = await withFileLock(`${ticketsDir()}.lock`, async () => {
        const now = readLine(Date.now(), ticketsDir());
        settle(now, Date.now(), ticketsDir());
        return now;
    });
    const jobs = await sampleJobs(line.running);
    const at = Date.now();
    const round = (value: number): number => Math.round(value * 100) / 100;
    await withPoolLock(() => dropTrials("ended"));
    const dims = { mode: mode.name, state: measuredState(config.policy.state, readTrials().length) };
    metrics.record(POOL_METRICS_PROJECT, "desk.felt", round(felt.loopMs), dims);
    metrics.record(POOL_METRICS_PROJECT, "desk.late", round(felt.lateMs), dims);

    for (const job of jobs) {
        if (isMissed(job) || (job.kind !== null && job.cores >= COUNTED_CORES)) {
            metrics.record(POOL_METRICS_PROJECT, "pool.busy", round(job.cores), {
                ...dims,
                kind: job.kind ?? "none",
                turn: job.ticket !== null,
            });
        }
    }

    const skipped = await keepLook({ at, jobs, skipped: [] }, { at, mode: mode.name, felt });

    for (const kind of skipped) {
        metrics.record(POOL_METRICS_PROJECT, "pool.skipped", 1, { kind });
    }

    logger.debug({ felt, mode: mode.name, jobs: jobs.length, home: env.paths.getHome() }, "pool: one look");
    return { felt, mode: mode.name, jobs };
}
