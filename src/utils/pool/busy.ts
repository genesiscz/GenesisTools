/** One process at the end of a sample, with the CPU time that it used in it. */
export interface BusyProcess {
    pid: number;
    ppid: number;
    name: string;
    startMs: number | null;
    usedMs: number;
}

export interface BusyJob {
    /** The process on top: the owner of a ticket, or the first program below an agent's shell. */
    pid: number;
    /** The id of the ticket that covers it, or null. */
    ticket: string | null;
    cores: number;
    ageMs: number | null;
}

const SHELLS: ReadonlySet<string> = new Set([
    "sh",
    "bash",
    "zsh",
    "dash",
    "fish",
    "env",
    "login",
    "sudo",
    "taskpolicy",
]);
/** Below this a job cannot matter. Asked of the sum: 64 workers of one command can each stay under it. */
const LEAST_CORES = 0.05;

/**
 * Pure: the busy cores of each job of an agent in one sample. A process counts for the ticket of the first owner above
 * it, else for the highest program above it that still carries an agent's variables. A process of the person is left
 * out, and so is a server that the pool leaves alone (`isAlone`).
 */
export function busyJobs(input: {
    processes: readonly BusyProcess[];
    tickets: ReadonlyMap<number, string>;
    isAgents(pid: number): boolean;
    isAlone(pid: number): boolean;
    now: number;
    sampleMs: number;
}): BusyJob[] {
    const byPid = new Map(input.processes.map((process) => [process.pid, process]));
    const jobs = new Map<number, BusyJob>();

    for (const process of input.processes) {
        const cores = process.usedMs / input.sampleMs;

        if (cores <= 0) {
            continue;
        }

        const top = topOf(process, byPid, input);

        if (!top) {
            continue;
        }

        const { startMs } = top.process;
        const job = jobs.get(top.process.pid) ?? {
            pid: top.process.pid,
            ticket: top.ticket,
            cores: 0,
            ageMs: startMs === null ? null : input.now - startMs,
        };
        job.cores += cores;
        jobs.set(top.process.pid, job);
    }

    return [...jobs.values()].filter(({ cores }) => cores >= LEAST_CORES).sort((a, b) => b.cores - a.cores);
}

function topOf(
    start: BusyProcess,
    byPid: ReadonlyMap<number, BusyProcess>,
    { tickets, isAgents, isAlone }: Pick<Parameters<typeof busyJobs>[0], "tickets" | "isAgents" | "isAlone">
): { process: BusyProcess; ticket: string | null } | null {
    const above: BusyProcess[] = [];

    for (let at: BusyProcess | undefined = start; at && above.length < 40; at = byPid.get(at.ppid)) {
        const ticket = tickets.get(at.pid);

        if (ticket) {
            return { process: at, ticket };
        }

        above.push(at);
    }

    if (!isAgents(start.pid) || isAlone(start.pid)) {
        return null;
    }

    // From the bottom up, as long as the environment is the agent's: the agent itself does not carry it.
    const last = above.findIndex((process) => !isAgents(process.pid));
    const own = last === -1 ? above : above.slice(0, last);
    const top = own.findLast((process) => !SHELLS.has(process.name)) ?? start;
    return { process: top, ticket: null };
}
