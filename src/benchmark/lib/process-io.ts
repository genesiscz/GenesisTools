import { readProcessResources } from "@genesiscz/utils/process/footprint";
import { childPids, listProcesses, readProcess, signalProcessTree } from "@genesiscz/utils/process/processes";

/** What one command cost, its child processes included. macOS only: elsewhere the disk and memory numbers are 0. */
export interface CommandCost {
    exitCode: number;
    wallMs: number;
    cpuMs: number;
    /** From the disk. A second run reads the same bytes from the file cache and shows 0: compare CPU too. */
    readMb: number;
    writtenMb: number;
    peakMb: number;
    processes: number;
    stdout: string;
}

const TREE_SAMPLE_MS = 8;
const DEFAULT_TIMEOUT_MS = 600_000;
const MB = 1e6;

/**
 * Runs a command and samples its process tree, because the kernel forgets a process's disk bytes when it ends: the last
 * `TREE_SAMPLE_MS` of a child can be missing. CPU comes from the wait call and is exact.
 *
 * A command that has not ended, or whose output a process it left behind still holds open, after `timeoutMs` is stopped
 * with its children and the call throws.
 */
export async function measureCommand(
    argv: string[],
    {
        timeoutMs = DEFAULT_TIMEOUT_MS,
        ...options
    }: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number } = {}
): Promise<CommandCost> {
    const startedAt = performance.now();
    const child = Bun.spawn(argv, { ...options, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const seen = new Map<number, { read: number; written: number; peak: number }>();
    /** Earlier processes whose pid a later one of the tree got. */
    const replaced: Array<{ read: number; written: number; peak: number }> = [];
    const sample = (pid: number): void => {
        const used = readProcessResources(pid);
        if (used) {
            const before = seen.get(pid);
            // The kernel's counters of one process never go down.
            if (before && (used.diskReadBytes < before.read || used.diskWrittenBytes < before.written)) {
                replaced.push(before);
            }

            seen.set(pid, { read: used.diskReadBytes, written: used.diskWrittenBytes, peak: used.peakFootprintBytes });
        }

        for (const next of childPids(pid)) {
            sample(next);
        }
    };
    const reader = child.stdout.getReader();
    const readAll = async (): Promise<string> => {
        const decoder = new TextDecoder();
        let text = "";
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
            text += decoder.decode(next.value, { stream: true });
        }

        return text + decoder.decode();
    };
    const stdout = readAll();
    let running = true;
    const ended = child.exited.finally(() => {
        running = false;
    });
    let timedOut = false;
    const deadline = setTimeout(() => {
        timedOut = true;
        if (running) {
            signalProcessTree(child.pid, { signal: "SIGKILL", includeSelf: true });
        }

        // A process that outlived its parent is in no tree any more: closing the stream ends the read.
        void reader.cancel();
    }, timeoutMs);
    while (running) {
        sample(child.pid);
        await Bun.sleep(TREE_SAMPLE_MS);
    }

    const output = await stdout;
    const exitCode = await ended;
    clearTimeout(deadline);
    if (timedOut) {
        throw new Error(`no end within ${timeoutMs} ms: ${argv.join(" ")}`);
    }

    const total = { read: 0, written: 0, peak: 0 };
    for (const used of [...seen.values(), ...replaced]) {
        total.read += used.read;
        total.written += used.written;
        total.peak = Math.max(total.peak, used.peak);
    }

    return {
        exitCode,
        wallMs: performance.now() - startedAt,
        cpuMs: Number(child.resourceUsage()?.cpuTime.total ?? 0) / 1000,
        readMb: total.read / MB,
        writtenMb: total.written / MB,
        peakMb: total.peak / MB,
        processes: seen.size + replaced.length,
        stdout: output,
    };
}

/** What one process used while it was watched. */
export interface WatchedProcess {
    pid: number;
    ppid: number;
    command: string;
    parent: string;
    /** Seconds into the watch at which it was first and last seen. */
    from: number;
    to: number;
    cpuMs: number;
    readMb: number;
    writtenMb: number;
    peakMb: number;
}

const SYSTEM_SOURCES = {
    list: () => listProcesses({ commands: false }),
    resources: readProcessResources,
    command: (pid: number) => readProcess(pid)?.command,
};

/** Every process of this user for `seconds`, the short ones too: a poller that ends in a second is in no `top`. */
export async function watchProcesses(options: {
    seconds: number;
    everyMs: number;
    /** Where the processes come from; tests give their own. */
    sources?: typeof SYSTEM_SOURCES;
}): Promise<WatchedProcess[]> {
    const sources = options.sources ?? SYSTEM_SOURCES;
    interface Seen {
        pid: number;
        ppid: number;
        command: string;
        from: number;
        to: number;
        first: { cpuMs: number; read: number; written: number };
        last: { cpuMs: number; read: number; written: number; peak: number };
    }
    // By pid and start time: the system gives the pid of an ended process to a new one.
    const seen = new Map<string, Seen>();
    const commandOf = new Map<number, string>();
    // Who was there at the start, read or not: such a process never counts what it used before the watch.
    const present = new Set<string>();
    const startedAt = performance.now();
    const elapsed = () => (performance.now() - startedAt) / 1000;
    for (let round = 0; elapsed() < options.seconds; round++) {
        for (const { pid, ppid, name, startMs } of sources.list()) {
            const identity = `${pid}:${startMs ?? ""}`;

            if (round === 0) {
                present.add(identity);
            }

            const used = sources.resources(pid);
            if (!used) {
                continue;
            }

            const last = {
                cpuMs: used.cpuMs,
                read: used.diskReadBytes,
                written: used.diskWrittenBytes,
                peak: used.peakFootprintBytes,
            };
            const known = seen.get(identity);
            if (known) {
                known.last = last;
                known.to = elapsed();
                continue;
            }

            const command = sources.command(pid) ?? name;
            // A process that was there before the watch only counts what it uses from now on.
            const first = present.has(identity) ? last : { cpuMs: 0, read: 0, written: 0 };
            commandOf.set(pid, command);
            seen.set(identity, { pid, ppid, command, from: elapsed(), to: elapsed(), first, last });
        }

        await Bun.sleep(options.everyMs);
    }

    return [...seen.values()].map(({ pid, ppid, command, from, to, first, last }) => ({
        pid,
        ppid,
        command,
        parent: commandOf.get(ppid) ?? "",
        from,
        to,
        cpuMs: last.cpuMs - first.cpuMs,
        readMb: (last.read - first.read) / MB,
        writtenMb: (last.written - first.written) / MB,
        peakMb: last.peak / MB,
    }));
}

/** A short name for a command line: `tools hub agents --session` for a bun process of this repository. */
export function commandLabel(command: string): string {
    const words = command.split(" ").filter(Boolean);
    const entry = words.findIndex((word) => /\/src\/[^ ]+\.tsx?$|\/tools$/.test(word));
    if (entry === -1) {
        return (words[0] ?? "").split("/").pop() ?? "";
    }

    const path = words[entry];
    const tool = path.endsWith("/tools")
        ? "tools"
        : `tools ${path.replace(/^.*\/src\//, "").replace(/\/index\.tsx?$/, "")}`;
    const args = words
        .slice(entry + 1)
        .filter((word) => /^--?[a-z][a-z-]*$|^[a-z][a-z-]*$/.test(word))
        .slice(0, 5);

    return [tool, ...args].join(" ");
}
