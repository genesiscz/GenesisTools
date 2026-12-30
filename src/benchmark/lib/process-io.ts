import { readProcessResources } from "@genesiscz/utils/process/footprint";
import { childPids, listProcesses, readProcess } from "@genesiscz/utils/process/processes";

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
const MB = 1e6;

/**
 * Runs a command and samples its process tree, because the kernel forgets a process's disk bytes when it ends: the last
 * `TREE_SAMPLE_MS` of a child can be missing. CPU comes from the wait call and is exact.
 */
export async function measureCommand(
    argv: string[],
    options: { cwd?: string; env?: Record<string, string | undefined> } = {}
): Promise<CommandCost> {
    const startedAt = performance.now();
    const child = Bun.spawn(argv, { ...options, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const seen = new Map<number, { read: number; written: number; peak: number }>();
    const sample = (pid: number): void => {
        const used = readProcessResources(pid);
        if (used) {
            seen.set(pid, { read: used.diskReadBytes, written: used.diskWrittenBytes, peak: used.peakFootprintBytes });
        }

        for (const next of childPids(pid)) {
            sample(next);
        }
    };
    const stdout = new Response(child.stdout).text();
    let running = true;
    const ended = child.exited.finally(() => {
        running = false;
    });
    while (running) {
        sample(child.pid);
        await Bun.sleep(TREE_SAMPLE_MS);
    }

    const total = { read: 0, written: 0, peak: 0 };
    for (const used of seen.values()) {
        total.read += used.read;
        total.written += used.written;
        total.peak = Math.max(total.peak, used.peak);
    }

    return {
        exitCode: await ended,
        wallMs: performance.now() - startedAt,
        cpuMs: Number(child.resourceUsage()?.cpuTime.total ?? 0) / 1000,
        readMb: total.read / MB,
        writtenMb: total.written / MB,
        peakMb: total.peak / MB,
        processes: seen.size,
        stdout: await stdout,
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

/** Every process of this user for `seconds`, the short ones too: a poller that ends in a second is in no `top`. */
export async function watchProcesses(options: { seconds: number; everyMs: number }): Promise<WatchedProcess[]> {
    interface Seen {
        ppid: number;
        command: string;
        from: number;
        to: number;
        first: { cpuMs: number; read: number; written: number };
        last: { cpuMs: number; read: number; written: number; peak: number };
    }
    const seen = new Map<number, Seen>();
    const startedAt = performance.now();
    const elapsed = () => (performance.now() - startedAt) / 1000;
    for (let round = 0; elapsed() < options.seconds; round++) {
        for (const { pid, ppid, name } of listProcesses({ commands: false })) {
            const used = readProcessResources(pid);
            if (!used) {
                continue;
            }

            const last = {
                cpuMs: used.cpuMs,
                read: used.diskReadBytes,
                written: used.diskWrittenBytes,
                peak: used.peakFootprintBytes,
            };
            const known = seen.get(pid);
            if (known) {
                known.last = last;
                known.to = elapsed();
                continue;
            }

            const command = readProcess(pid)?.command ?? name;
            // A process that was there before the watch only counts what it uses from now on.
            const first = round === 0 ? last : { cpuMs: 0, read: 0, written: 0 };
            seen.set(pid, { ppid, command, from: elapsed(), to: elapsed(), first, last });
        }

        await Bun.sleep(options.everyMs);
    }

    return [...seen].map(([pid, { ppid, command, from, to, first, last }]) => ({
        pid,
        ppid,
        command,
        parent: seen.get(ppid)?.command ?? "",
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
