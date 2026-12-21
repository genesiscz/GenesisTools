/**
 * The one place GenesisTools asks the OS about processes; sockets are in `sockets.ts`, open files in
 * `process-files.ts`, and the dependency-free subset in `process-basics.ts`. Every function picks the cheapest
 * complete reader the platform has, so a caller never branches on the platform and never spawns `ps`, `lsof` or
 * `pgrep` itself (lint rule `no-process-tool-spawn`):
 *
 * - macOS: the kernel through `bun:ffi` (`libproc-table.ts`, `socket-owner.ts`, `cwd.ts`). The whole table costs about
 *   1 ms of CPU where one `ps -axo` cost 68 ms. Two things only the setuid `ps` may read: another user's command line,
 *   and another user's CPU and memory. The `otherUsers` options fetch exactly those rows with ONE batched `ps`.
 * - Linux: `/proc` (`linux-proc.ts`), which shows every user's command line and usage.
 * - Windows: one PowerShell CIM query and `netstat -ano` (`windows-cim.ts`).
 * - Where the kernel read is unavailable (the libproc self-check failed, or another platform): one `ps` or `lsof`.
 *
 * Nothing here throws for a process that is gone or unreadable: a reader answers null, a list leaves it out.
 */

import { CString, type Pointer, read } from "bun:ffi";
import { readFileSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { basename } from "node:path";
import { libSystem } from "@genesiscz/utils/fs/native/libsystem";
import { logger } from "@genesiscz/utils/logger";
import { capture, captureSync } from "./capture";
import { ownLineage } from "./cwd";
import {
    listChildPids,
    listProcessTable,
    listTtyTable,
    type ProcessTableRow,
    readCpuPercent,
    readProcessUsage as readLibprocUsage,
    readProcessArgs,
    readProcessPath,
    readProcessRow,
    readPsCommand,
} from "./libproc-table";
import { type LinuxProcess, listProcProcesses, readProcEnviron, readProcExe, readProcProcess } from "./linux-proc";
import { darwinKernel, processPlatform } from "./os";
import { batchPsInfo, listPsTable, PS_COLUMNS_SPEC, type PsRow, parseCpuTime, parsePsLine } from "./ps";
import { type CimProcess, listCimProcesses } from "./windows-cim";

/** Every `ps` fallback gets a deadline: a blocked `ps` would otherwise stall the caller's thread for good. */
const PS_DEADLINE_MS = 5_000;

/** What `/proc/<pid>/exe` appends once the file was replaced (an upgrade) or removed; `ps` never shows it. */
const DELETED_EXE = / \(deleted\)$/;

/** Linux keeps a process's name (`comm`) to 15 bytes; a shorter one was never cut. */
const LINUX_COMM_BYTES = 15;

export interface ProcessEntry {
    pid: number;
    ppid: number;
    /** Process group; null on Windows. */
    pgid: number | null;
    /** Effective uid; null on Windows. */
    uid: number | null;
    /**
     * The kernel's name: macOS `p_comm` (cut at 16 bytes), Linux comm (cut at 15), Windows image name.
     * {@link findProcesses} completes a cut name before it compares.
     */
    name: string;
    /** The command line as `ps -o command=` prints it; null when not asked for or withheld (see `otherUsers`). */
    command: string | null;
    /** The terminal as `ps -o tty=` prints it (`ttys003`, `pts/2`); null for none. */
    tty: string | null;
    /** Start time in epoch ms; null when unknown. */
    startMs: number | null;
    zombie: boolean;
    /**
     * The first letter of `ps -o state=`: S, T, Z, and R on Linux. macOS reads every live process as S (see
     * `readProcessUsages`' `running`); Windows reads "?".
     */
    state: string;
}

export interface ProcessUsageEntry {
    pid: number;
    rssBytes: number;
    /** User plus system CPU time since the process started. */
    cpuTimeMs: number;
    /** Null where the platform cannot count them cheaply (another user's process on macOS). */
    threads: number | null;
    /** A thread is on a CPU (`ps` state R); null where unknown (another user's process on macOS, Windows). */
    running: boolean | null;
}

export interface ListProcessesOptions {
    /** Read each command line (one kernel read per process). Default true. */
    commands?: boolean;
    /**
     * Also read the command lines macOS withholds from this user (other users' processes): ONE batched `ps` for
     * exactly those rows. Off by default; on other platforms every command line is readable anyway.
     */
    otherUsers?: boolean;
}

export interface ProcessMatch {
    /** Exact short name, as `pgrep -x <name>` compares it. */
    name?: string;
    /** A substring or pattern of the command line, as `pgrep -f`. */
    command?: string | RegExp;
    uid?: number;
    /** See {@link ListProcessesOptions.otherUsers}; only matters with `command`. */
    otherUsers?: boolean;
    /** Also match this process and its ancestors, which `pgrep` leaves out (so a `-f` pattern never finds its caller). */
    includeAncestors?: boolean;
}

const ownUid = (): number => process.geteuid?.() ?? -1;

function fromDarwinRow(row: ProcessTableRow, command: string | null): ProcessEntry {
    return {
        pid: row.pid,
        ppid: row.ppid,
        pgid: row.pgid,
        uid: row.uid,
        name: row.comm,
        command,
        tty: row.tty,
        startMs: row.startMs,
        zombie: row.zombie,
        state: row.state,
    };
}

/** `ps` prints a kernel thread or a process with an empty argv as `[comm]`. */
/** The command line `ps` prints; `[comm]` for a kernel thread or zombie, null when the read failed (unknown). */
function linuxCommand(process: LinuxProcess): string | null {
    if (process.argvUnreadable) {
        return null;
    }

    return process.argv.length > 0 ? process.argv.join(" ") : `[${process.comm}]`;
}

function fromLinux(process: LinuxProcess, commands: boolean): ProcessEntry {
    return {
        pid: process.pid,
        ppid: process.ppid,
        pgid: process.pgid,
        uid: process.uid,
        name: process.comm,
        command: commands ? linuxCommand(process) : null,
        tty: process.tty,
        startMs: process.startMs,
        zombie: process.state === "Z",
        state: process.state,
    };
}

function fromCim(process: CimProcess, commands: boolean): ProcessEntry {
    return {
        pid: process.pid,
        ppid: process.ppid ?? 0,
        pgid: null,
        uid: null,
        name: process.name,
        command: commands ? (process.command ?? process.name) : null,
        tty: null,
        startMs: process.startMs,
        zombie: false,
        state: "?",
    };
}

/**
 * ONE `ps` for the rows of `pids`, however many. One pid is `-p` (about 1 ms of CPU); a list never is, because
 * `ps -p a,b` costs about 75 ms for 2 to 60 pids on macOS 26, three times the whole table (`-A`, about 24 ms for
 * 1,250 processes). With `owners`, the effective uids of `pids`, `-u` lists only their processes: about 11 ms for the
 * 323 processes of 41 other users, measured 2026-10-15. Owners that include this user cover most of the table, where
 * `-u` cost more than `-A` (65.5 ms against 58.0 with command lines), so those stay `-A`. `columns` starts with `pid=`;
 * each kept line is the text after the pid.
 */
function psLinesFor(pids: number[], columns: string, owners: number[] = []): Map<number, string> {
    if (pids.length === 0) {
        return new Map();
    }

    const select = psSelect(pids, owners);
    let result = captureSync("ps", ["-o", columns, ...select], { timeoutMs: PS_DEADLINE_MS });

    if (select[0] === "-u" && result.status !== 0) {
        result = captureSync("ps", ["-o", columns, "-A"], { timeoutMs: PS_DEADLINE_MS });
    }

    return psLinesOf(result.stdout, pids);
}

/** {@link psLinesFor} without blocking the event loop, for a caller with a render loop or a server. */
async function psLinesForAsync(
    pids: number[],
    columns: string,
    owners: number[],
    timeoutMs: number
): Promise<Map<number, string>> {
    if (pids.length === 0) {
        return new Map();
    }

    const select = psSelect(pids, owners);

    try {
        let result = await capture("ps", ["-o", columns, ...select], { timeoutMs });

        if (select[0] === "-u" && result.status !== 0 && !result.timedOut) {
            result = await capture("ps", ["-o", columns, "-A"], { timeoutMs });
        }

        return psLinesOf(result.stdout, pids);
    } catch (error) {
        logger.warn({ error }, "ps could not be spawned; the rows the kernel withholds keep what the kernel read");
        return new Map();
    }
}

/** The `ps` selection for {@link psLinesFor}: `-p` for one pid, `-u` for other users only, else `-A`. */
function psSelect(pids: number[], owners: number[]): string[] {
    // `ps -u` takes login names; a uid with none (or the -2 that `nobody` is to `ps`) fails the whole call.
    const users = owners.map((uid) => userName(uid));

    if (pids.length === 1) {
        return ["-p", String(pids[0])];
    }

    return owners.length > 0 && !owners.includes(ownUid()) && users.every((name) => name !== null)
        ? ["-u", users.join(",")]
        : ["-A"];
}

/** The lines of `stdout` whose pid is one of `pids`, each as the text after its pid. */
function psLinesOf(stdout: string, pids: number[]): Map<number, string> {
    const wanted = new Set(pids);
    const lines = new Map<number, string>();

    for (const line of stdout.split("\n")) {
        const match = line.match(/^\s*(\d+)\s+(.*)$/);

        if (match && wanted.has(Number(match[1]))) {
            lines.set(Number(match[1]), match[2]);
        }
    }

    return lines;
}

/** The command lines of `pids` from one `ps`: what macOS withholds from libproc for other users. */
function psCommands(pids: number[]): Map<number, string> {
    return new Map([...psLinesFor(pids, "pid=,command=")].map(([pid, rest]) => [pid, rest.trimEnd()]));
}

/** `rss= time=` (KB and `ps` CPU time) as a usage entry; null when the line does not parse. */
function psUsage(pid: number, rssKb: string, time: string): ProcessUsageEntry | null {
    const cpuTimeMs = parseCpuTime(time);
    const rss = Number(rssKb);

    if (cpuTimeMs === null || !Number.isFinite(rss)) {
        return null;
    }

    return { pid, rssBytes: rss * 1024, cpuTimeMs, threads: null, running: null };
}

/** `lstart` as `ps` prints it: `Tue Oct 13 15:32:57 2026`, local time. */
function parseLstart(text: string): number | null {
    const ms = Date.parse(text);
    return Number.isNaN(ms) ? null : ms;
}

const PS_FALLBACK_COLUMNS = "pid=,ppid=,pgid=,uid=,tty=,state=,lstart=,comm=";

/** The whole table from one `ps`, where no kernel reader works. */
function psTable(commands: boolean): ProcessEntry[] {
    const entries = parseFallbackPsTable(
        captureSync("ps", ["-axo", PS_FALLBACK_COLUMNS], { timeoutMs: PS_DEADLINE_MS }).stdout
    );

    if (commands) {
        const lines = psCommands(entries.map((entry) => entry.pid));

        for (const entry of entries) {
            entry.command = lines.get(entry.pid) ?? null;
        }
    }

    return entries;
}

/** `ps -axo pid=,ppid=,pgid=,uid=,tty=,state=,lstart=,comm=` as entries without a command. */
export function parseFallbackPsTable(stdout: string): ProcessEntry[] {
    const entries: ProcessEntry[] = [];

    for (const line of stdout.split("\n")) {
        // pid ppid pgid uid tty state, then lstart (5 words), then comm (a path that may hold spaces).
        const match = line.match(
            /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/
        );

        if (!match) {
            continue;
        }

        entries.push({
            pid: Number(match[1]),
            ppid: Number(match[2]),
            pgid: Number(match[3]),
            uid: Number(match[4]),
            name: basename(match[8].trim()),
            command: null,
            tty: match[5] === "??" || match[5] === "?" ? null : match[5],
            startMs: parseLstart(match[7]),
            zombie: match[6].startsWith("Z"),
            state: match[6].slice(0, 1),
        });
    }

    return entries;
}

/** Every process on the machine. */
export function listProcesses(options: ListProcessesOptions = {}): ProcessEntry[] {
    const commands = options.commands !== false;

    switch (processPlatform()) {
        case "linux":
            return listProcProcesses(undefined, { argv: commands }).map((process) => fromLinux(process, commands));
        case "win32":
            return listCimProcesses().map((process) => fromCim(process, commands));
        default:
            break;
    }

    const rows = darwinKernel() ? listProcessTable() : null;

    if (rows === null) {
        return psTable(commands);
    }

    const uid = ownUid();
    const entries = rows.map((row) =>
        fromDarwinRow(row, commands && (row.uid === uid || uid === 0) && !row.zombie ? readPsCommand(row.pid) : null)
    );

    if (commands && options.otherUsers) {
        const withheld = entries.filter((entry) => entry.command === null && !entry.zombie).map((entry) => entry.pid);
        const lines = withheld.length > 0 ? psCommands(withheld) : new Map<number, string>();

        for (const entry of entries) {
            entry.command ??= lines.get(entry.pid) ?? null;
        }
    }

    return entries;
}

/** One process, or null when it is gone. */
export function readProcess(pid: number, options: Pick<ListProcessesOptions, "otherUsers"> = {}): ProcessEntry | null {
    if (!Number.isInteger(pid) || pid < 0) {
        return null;
    }

    switch (processPlatform()) {
        case "linux": {
            const process = readProcProcess(pid);
            return process ? fromLinux(process, true) : null;
        }
        case "win32": {
            const [process] = listCimProcesses(pid);
            return process ? fromCim(process, true) : null;
        }
        default:
            break;
    }

    if (!darwinKernel()) {
        const [entry] = parseFallbackPsTable(
            captureSync("ps", ["-o", PS_FALLBACK_COLUMNS, "-p", String(pid)], { timeoutMs: PS_DEADLINE_MS }).stdout
        );
        return entry ? { ...entry, command: psCommands([pid]).get(pid) ?? null } : null;
    }

    const row = readProcessRow(pid);

    if (!row) {
        return null;
    }

    const command = row.zombie ? null : readPsCommand(pid);
    return fromDarwinRow(row, command ?? (options.otherUsers ? (psCommands([pid]).get(pid) ?? null) : null));
}

/** The direct children of `pid`, ascending (`pgrep -P`). */
export function childPids(pid: number): number[] {
    const fromKernel = darwinKernel() ? listChildPids(pid) : null;

    if (fromKernel) {
        return fromKernel.filter((child) => child !== pid).sort((a, b) => a - b);
    }

    return listProcesses({ commands: false })
        .filter((entry) => entry.ppid === pid && entry.pid !== pid)
        .map((entry) => entry.pid)
        .sort((a, b) => a - b);
}

/** Every descendant of `pid`, breadth first. */
export function descendantPids(pid: number): number[] {
    const found: number[] = [];
    const seen = new Set([pid]);
    // macOS: one kernel call per process in the tree, which is a handful. Elsewhere, or without libproc: the table once.
    let queue = darwinKernel() ? listChildPids(pid) : null;
    const childrenOf = queue !== null ? (parent: number) => listChildPids(parent) ?? [] : tableChildren();
    queue ??= childrenOf(pid);

    while (queue.length > 0) {
        const next: number[] = [];

        for (const child of queue) {
            if (!seen.has(child)) {
                seen.add(child);
                found.push(child);
                next.push(...childrenOf(child));
            }
        }

        queue = next;
    }

    return found;
}

/**
 * Signals every descendant of `pid`, deepest first, then `pid` itself with `includeSelf`. The tree is read in this
 * call, so only processes below the caller's own are hit; one that ended meanwhile is skipped. Returns the pids it
 * signalled. The screen recorder's stop and the REPL's worker cleanup each had a copy of this walk.
 */
export function signalProcessTree(
    pid: number,
    {
        signal = "SIGTERM",
        includeSelf = false,
        descendants = descendantPids,
        kill = (target: number, sent: NodeJS.Signals) => {
            // pid-verified: a descendant of the caller's own pid, read from the live process table in this call.
            process.kill(target, sent);
        },
    }: {
        signal?: NodeJS.Signals;
        includeSelf?: boolean;
        descendants?: (pid: number) => number[];
        kill?: (pid: number, signal: NodeJS.Signals) => void;
    } = {}
): number[] {
    const signalled: number[] = [];

    for (const member of [...descendants(pid).reverse(), ...(includeSelf ? [pid] : [])]) {
        try {
            // pid-verified: read from the kernel in this call, at or below the caller's own child.
            kill(member, signal);
            signalled.push(member);
        } catch (error) {
            logger.debug({ error, pid: member, signal }, "process already ended before its signal");
        }
    }

    return signalled;
}

function tableChildren(): (parent: number) => number[] {
    const byParent = new Map<number, number[]>();

    for (const entry of listProcesses({ commands: false })) {
        byParent.set(entry.ppid, [...(byParent.get(entry.ppid) ?? []), entry.pid]);
    }

    return (parent) => byParent.get(parent) ?? [];
}

/** `pid`, its parent, its grandparent, … up to `maxDepth` or the root, each with its command when readable. */
export function ancestry(pid: number, maxDepth = 64): ProcessEntry[] {
    const chain: ProcessEntry[] = [];
    const seen = new Set<number>();
    let current: number | null = pid;

    while (current !== null && current > 0 && !seen.has(current) && chain.length < maxDepth) {
        seen.add(current);
        const entry = readProcess(current);

        if (!entry) {
            break;
        }

        chain.push(entry);
        current = entry.ppid;
    }

    return chain;
}

/** The longest name the kernel keeps: 16 bytes on macOS (`p_comm`), 15 on Linux (`comm`). Windows keeps the whole. */
function kernelNameLength(): number {
    return processPlatform() === "linux" ? 15 : 16;
}

/**
 * The whole name of a process whose kernel name may be cut: the basename of `argv[0]` (this user's processes), else
 * of the executable path (any user's). So "Brave Browser Nightly" matches although `p_comm` holds "Brave Browser Ni".
 * On Linux this also fixes procps, whose `pgrep -x google-chrome-stable` can never match.
 */
function fullName(entry: ProcessEntry): string {
    if (processPlatform() === "linux") {
        const process = readProcProcess(entry.pid);
        const path = process?.argv[0] ?? readProcExe(entry.pid);
        return path ? basename(path) : entry.name;
    }

    const path = readProcessArgs(entry.pid)?.argv[0] ?? readProcessPath(entry.pid);
    return path ? basename(path) : entry.name;
}

function nameMatches(entry: ProcessEntry, name: string): boolean {
    if (processPlatform() === "win32") {
        // Windows image names ignore case, and CIM can report "Opera.exe" for a registry's "opera.exe" (tasklist's
        // answers were lowercased before the comparison for the same reason).
        return entry.name.toLowerCase() === name.toLowerCase();
    }

    if (entry.name.length < kernelNameLength()) {
        return entry.name === name;
    }

    // A full-length kernel name may be a cut ("Brave Browser He"), so it never matches on its own: the whole name must.
    return name.startsWith(entry.name) && fullName(entry) === name;
}

/**
 * Processes matching every given field, ascending by pid: `pgrep -x <name>`, `pgrep -f <pattern>`, `-U <uid>`. Like
 * `pgrep`, it leaves out this process and its ancestors unless `includeAncestors`. Checked against macOS `pgrep -x` on
 * 2026-10-14: 608 of 613 names equal. The rest: processes that rewrote `argv[0]` (`claude bg-pty-host`, the login
 * shell `-zsh`), which `pgrep` compares by that text and this by the kernel name; a 48-byte name, which `pgrep` never
 * matches; and launchd, which `pgrep` counts as everyone's ancestor.
 */
export function findProcesses(match: ProcessMatch): ProcessEntry[] {
    const wantsCommand = match.command !== undefined;
    const name = match.name;
    const lineage = match.includeAncestors ? new Set<number>() : ownLineage();
    const pattern = typeof match.command === "string" ? undefined : match.command;
    const needle = typeof match.command === "string" ? match.command : undefined;

    return listProcesses({ commands: wantsCommand, otherUsers: match.otherUsers })
        .filter((entry) => {
            if (entry.zombie || lineage.has(entry.pid)) {
                return false;
            }

            if (name !== undefined && !nameMatches(entry, name)) {
                return false;
            }

            if (match.uid !== undefined && entry.uid !== match.uid) {
                return false;
            }

            if (needle !== undefined && !entry.command?.includes(needle)) {
                return false;
            }

            return pattern === undefined || pattern.test(entry.command ?? "");
        })
        .sort((a, b) => a.pid - b.pid);
}

/** The processes on terminal `tty` (`ps -t`); accepts `ttys003`, `s003`, `/dev/ttys003` or `pts/2`. */
export function processesOnTty(tty: string): ProcessEntry[] {
    return ttyProcessReader()(tty);
}

/**
 * A `processesOnTty` for many terminals in one pass: where the kernel cannot list one terminal alone, the process
 * table is read once, on the first terminal asked, and reused for the others.
 */
export function ttyProcessReader(): (tty: string) => ProcessEntry[] {
    let table: ProcessEntry[] | undefined;

    return (tty) => {
        const bare = tty.replace(/^\/dev\//, "");
        const wanted = new Set([bare, bare.startsWith("tty") ? bare.slice(3) : `tty${bare}`]);
        const rows = darwinKernel() ? ttyRows(bare) : null;

        if (rows) {
            return rows.map((row) => fromDarwinRow(row, readPsCommand(row.pid)));
        }

        // The table first and the command lines of the few processes on the terminal after, not of every process.
        table ??= listProcesses({ commands: false });
        return table
            .filter((entry) => entry.tty !== null && wanted.has(entry.tty))
            .map((entry) => readProcess(entry.pid) ?? entry);
    };
}

/** The kernel's rows for terminal `bare` (`ttys003` or `s003`); null when the device or the read is not there. */
function ttyRows(bare: string): ProcessTableRow[] | null {
    try {
        return listTtyTable(statSync(`/dev/${bare.startsWith("tty") ? bare : `tty${bare}`}`).rdev);
    } catch {
        return null;
    }
}

/**
 * Which of `names` have a running process, from one table read: `pgrep -x` per name without the spawns (18 browser
 * names cost 18 `pgrep` processes). Same name rule and ancestor exclusion as {@link findProcesses}.
 */
export function runningNames(names: string[]): Set<string> {
    const lineage = ownLineage();
    const running = new Set<string>();

    for (const entry of listProcesses({ commands: false })) {
        if (entry.zombie || lineage.has(entry.pid)) {
            continue;
        }

        for (const name of names) {
            if (!running.has(name) && nameMatches(entry, name)) {
                running.add(name);
            }
        }
    }

    return running;
}

/** `KEY=value` pairs of the process environment; null when withheld (another user's process, Windows). */
export function readProcessEnvironment(pid: number): Record<string, string> | null {
    const pairs =
        processPlatform() === "linux"
            ? readProcEnviron(pid)
            : darwinKernel()
              ? (readProcessArgs(pid, { env: true })?.env ?? null)
              : null;

    if (pairs === null) {
        return null;
    }

    const environment: Record<string, string> = {};

    for (const pair of pairs) {
        const equals = pair.indexOf("=");

        if (equals > 0) {
            environment[pair.slice(0, equals)] = pair.slice(equals + 1);
        }
    }

    return environment;
}

/**
 * Only the requested keys of a process's environment, each value with its trailing whitespace cut and an empty one left
 * out. A missing or unreadable environment gives `{}`, so whatever the caller attributes from it stays unknown (the
 * teams view's account, the gateway's remote caller). `environment` replaces the reader in a test.
 */
export function readProcessEnvKeys(
    pid: number,
    keys: readonly string[],
    environment: (pid: number) => Record<string, string> | null = readProcessEnvironment
): Record<string, string> {
    const all = environment(pid);
    const found: Record<string, string> = {};

    for (const key of keys) {
        const value = all?.[key]?.trimEnd();

        if (value) {
            found[key] = value;
        }
    }

    return found;
}

/** The executable's path (the image name on Windows); null when the process is gone or the OS withholds it. */
export function readExecutablePath(pid: number): string | null {
    switch (processPlatform()) {
        case "linux":
            return readProcExe(pid)?.replace(DELETED_EXE, "") ?? readProcProcess(pid)?.comm ?? null;
        case "win32":
            return listCimProcesses(pid)[0]?.executable ?? null;
        default:
            break;
    }

    if (darwinKernel()) {
        return readProcessPath(pid);
    }

    const result = captureSync("ps", ["-o", "comm=", "-p", String(pid)], { timeoutMs: PS_DEADLINE_MS });
    return result.status === 0 ? result.stdout.trim() || null : null;
}

/**
 * The name `ps -o comm=` prints for a listed process, without its cut. macOS prints argv[0]: the kernel gives it for this
 * user's processes (measured 2026-10-15: 934 of 934 equal to `ps`), and another user's falls back to the executable's
 * path (294 of 320 equal). Only the setuid `ps` reads another user's argv, so {@link listProcessesWithUsage} with
 * `otherUsers` and no command lines takes their names from the `ps` that reads their usage. Linux prints the kernel
 * name cut at 15 bytes, so a name
 * the kernel cut becomes the executable's file name that starts with it; an uncut one stays as it is, since
 * `python3` started through a symlink to `python3.13` is `python3` to `ps` and in its command line. Windows: the
 * image name. Not the resolved executable path: a launcher such as `gt-hub` that is still a hard link of bun resolves to
 * whichever name of bun the kernel looked up last, and a listed name the command line does not contain fails the dev dashboard's kill check.
 */
export function readListedName(entry: Pick<ProcessEntry, "pid" | "name">): string {
    switch (processPlatform()) {
        case "linux": {
            if (entry.name.length < LINUX_COMM_BYTES) {
                return entry.name;
            }

            const file = basename(readProcExe(entry.pid)?.replace(DELETED_EXE, "") ?? "");
            return file.startsWith(entry.name) ? file : entry.name;
        }
        case "win32":
            return entry.name;
        default:
            break;
    }

    if (!darwinKernel()) {
        // The `ps` table's name is `comm` already.
        return entry.name;
    }

    return readProcessArgs(entry.pid)?.argv[0] || readProcessPath(entry.pid) || entry.name;
}

/** CPU time over the process's life in percent, as Linux and Windows `ps` print `%cpu`; null when unknown. */
function lifetimePercent(cpuTimeMs: number | null, startMs: number | null, now: number): number | null {
    return cpuTimeMs === null || startMs === null || now <= startMs ? null : (100 * cpuTimeMs) / (now - startMs);
}

/**
 * `ps -o %cpu=` of each pid. On macOS that is recent usage, not CPU time over the process's life: the kernel answers
 * for this user's processes, and with `otherUsers` the rest come from ONE batched `ps`. Linux and Windows `ps` print
 * CPU time over the process's life, and so does this. A pid with no answer is absent.
 */
export function readCpuPercents(
    pids: number[],
    options: Pick<ListProcessesOptions, "otherUsers"> = {}
): Map<number, number> {
    const percents = new Map<number, number>();
    const now = Date.now();

    if (pids.length === 0) {
        return percents;
    }

    switch (processPlatform()) {
        case "linux":
            for (const pid of pids) {
                const process = readProcProcess(pid);
                const percent = process ? lifetimePercent(process.cpuTimeMs, process.startMs, now) : null;

                if (percent !== null) {
                    percents.set(pid, percent);
                }
            }

            return percents;
        case "win32": {
            const wanted = new Set(pids);

            for (const process of listCimProcesses()) {
                const percent = wanted.has(process.pid)
                    ? lifetimePercent(process.cpuTimeMs, process.startMs, now)
                    : null;

                if (percent !== null) {
                    percents.set(process.pid, percent);
                }
            }

            return percents;
        }
        default:
            break;
    }

    const missing: number[] = [];

    for (const pid of pids) {
        const percent = darwinKernel() ? readCpuPercent(pid) : null;

        if (percent === null) {
            missing.push(pid);
        } else {
            percents.set(pid, percent);
        }
    }

    if (options.otherUsers || !darwinKernel()) {
        for (const [pid, rest] of psLinesFor(missing, "pid=,pcpu=")) {
            const percent = Number.parseFloat(rest);

            if (Number.isFinite(percent)) {
                percents.set(pid, percent);
            }
        }
    }

    return percents;
}

/**
 * CPU, memory and thread count of each pid. On macOS the kernel answers for this user's processes; with
 * `otherUsers` the rest come from ONE batched `ps` (without a thread count). A pid that is gone is absent.
 */
function linuxUsage(process: LinuxProcess): ProcessUsageEntry {
    return {
        pid: process.pid,
        rssBytes: process.rssBytes,
        cpuTimeMs: process.cpuTimeMs,
        threads: process.threads,
        running: process.state === "R",
    };
}

export function readProcessUsages(
    pids: number[],
    options: Pick<ListProcessesOptions, "otherUsers"> = {}
): Map<number, ProcessUsageEntry> {
    const usages = new Map<number, ProcessUsageEntry>();

    // No process asked for: nothing to read, and on Windows every read is a PowerShell start.
    if (pids.length === 0) {
        return usages;
    }

    switch (processPlatform()) {
        case "linux":
            for (const pid of pids) {
                const process = readProcProcess(pid);

                if (process) {
                    usages.set(pid, linuxUsage(process));
                }
            }

            return usages;
        case "win32": {
            const wanted = new Set(pids);

            for (const process of listCimProcesses()) {
                if (wanted.has(process.pid)) {
                    usages.set(process.pid, {
                        pid: process.pid,
                        rssBytes: process.rssBytes ?? 0,
                        cpuTimeMs: process.cpuTimeMs ?? 0,
                        threads: process.threads,
                        running: null,
                    });
                }
            }

            return usages;
        }
        default:
            break;
    }

    const missing: number[] = [];

    for (const pid of pids) {
        const usage = darwinKernel() ? readLibprocUsage(pid) : null;

        if (usage) {
            usages.set(pid, { pid, ...usage });
        } else {
            missing.push(pid);
        }
    }

    if (options.otherUsers || !darwinKernel()) {
        for (const [pid, rest] of psLinesFor(missing, "pid=,rss=,time=")) {
            const [rssKb = "", time = ""] = rest.trim().split(/\s+/);
            const usage = psUsage(pid, rssKb, time);

            if (usage) {
                usages.set(pid, usage);
            }
        }
    }

    return usages;
}

export interface ProcessWithUsage extends ProcessEntry {
    /** Null for another user's process on macOS without `otherUsers`. */
    usage: ProcessUsageEntry | null;
    /** With `names`: what `ps -o comm=` prints, without its cut ({@link readListedName}). */
    listedName?: string;
    /** With `cpuPercent`: what `ps -o %cpu=` prints ({@link readCpuPercents}); absent when unknown. */
    cpuPercent?: number;
}

export interface ProcessesWithUsageOptions extends Pick<ListProcessesOptions, "otherUsers" | "commands"> {
    /** Fill `listedName`, the name `ps -o comm=` printed. */
    names?: boolean;
    /** Fill `cpuPercent`, the `%cpu` `ps` printed (on macOS recent usage, not CPU time over the process's life). */
    cpuPercent?: boolean;
}

/**
 * Metadata and usage for distinct requested pids only. Linux reads each proc entry once; macOS reads only those
 * kernel rows and their usage. Windows and the non-kernel fallback share one table read, never one per pid.
 * An empty request does no process reads; gone or unreadable processes are omitted. `cpuPercent` fills `ps`'s %cpu in
 * the same pass (on macOS for this user's processes only: no `ps` is spawned here).
 */
export function readProcessesWithUsage(
    pids: number[],
    options: Pick<ProcessesWithUsageOptions, "cpuPercent"> = {}
): ProcessWithUsage[] {
    const wanted = new Set(pids.filter((pid) => Number.isInteger(pid) && pid >= 0));

    if (wanted.size === 0) {
        return [];
    }

    if (processPlatform() === "linux") {
        const now = Date.now();
        return [...wanted].flatMap((pid) => {
            const entry = readProcProcess(pid);
            if (!entry) {
                return [];
            }

            const percent = options.cpuPercent ? lifetimePercent(entry.cpuTimeMs, entry.startMs, now) : null;
            return [
                {
                    ...fromLinux(entry, true),
                    usage: linuxUsage(entry),
                    ...(percent !== null ? { cpuPercent: percent } : {}),
                },
            ];
        });
    }

    if (!darwinKernel()) {
        return listProcessesWithUsage({ cpuPercent: options.cpuPercent }).filter((entry) => wanted.has(entry.pid));
    }

    const entries = [...wanted].flatMap((pid) => {
        const entry = readProcess(pid);
        return entry ? [entry] : [];
    });
    const usages = readProcessUsages(entries.map((entry) => entry.pid));
    return entries.map((entry) => {
        const percent = options.cpuPercent ? readCpuPercent(entry.pid) : null;
        return { ...entry, usage: usages.get(entry.pid) ?? null, ...(percent !== null ? { cpuPercent: percent } : {}) };
    });
}

/**
 * Every process with its command line and usage: `ps -axo pid,ppid,user,state,pcpu,rss,lstart,command` without the
 * spawn. On macOS, `otherUsers` fills in what the kernel withholds from this user (another user's command line,
 * memory and CPU time) with ONE batched `ps`, never one per question. `commands: false` leaves every command line
 * null, for a caller that names a process by its executable: the `ps` then skips its most expensive column (about
 * 25 ms instead of 55 on 1,300 processes). `names` and `cpuPercent` add what `ps -o comm=,%cpu=` printed; other users'
 * %cpu, and with `commands: false` their names, come from the same batched `ps` (with command lines, their names are
 * the executable's path, see {@link readListedName}).
 */
export function listProcessesWithUsage(options: ProcessesWithUsageOptions = {}): ProcessWithUsage[] {
    const commands = options.commands !== false;
    const now = Date.now();

    if (processPlatform() === "win32") {
        return listCimProcesses().map((process) => {
            const entry = fromCim(process, commands);
            const percent = options.cpuPercent ? lifetimePercent(process.cpuTimeMs, process.startMs, now) : null;
            return {
                ...entry,
                usage: {
                    pid: process.pid,
                    rssBytes: process.rssBytes ?? 0,
                    cpuTimeMs: process.cpuTimeMs ?? 0,
                    threads: process.threads,
                    running: null,
                },
                ...(options.names ? { listedName: entry.name } : {}),
                ...(percent !== null ? { cpuPercent: percent } : {}),
            };
        });
    }

    if (processPlatform() === "linux") {
        // One /proc read per process already holds the usage; readProcessUsages would read every process again.
        return listProcProcesses(undefined, { argv: commands }).map((process) => {
            const entry = fromLinux(process, commands);
            const percent = options.cpuPercent ? lifetimePercent(process.cpuTimeMs, process.startMs, now) : null;
            return {
                ...entry,
                usage: linuxUsage(process),
                ...(options.names ? { listedName: readListedName(entry) } : {}),
                ...(percent !== null ? { cpuPercent: percent } : {}),
            };
        });
    }

    const fillFromPs = options.otherUsers === true;
    // The `ps` that fills other users' rows prints every command line anyway, so reading them from the kernel first
    // would read each one twice (about 10 ms of sysctls on 1,300 processes).
    const entries = listProcesses({ commands: commands && !fillFromPs });
    const usages = readProcessUsages(entries.map((entry) => entry.pid));
    const percents = options.cpuPercent
        ? readCpuPercents(entries.map((entry) => entry.pid))
        : new Map<number, number>();

    // Another user's argv[0], the name `ps -o comm=` prints, only the setuid `ps` reads. It rides on the `ps` that
    // fills their usage, as the last column, when no command line holds that place: 16 ms with it, 11 without.
    const psNames = new Map<number, string>();

    if (fillFromPs) {
        const byPid = new Map(entries.map((entry) => [entry.pid, entry]));
        const missing = entries.filter((entry) => !entry.zombie && (commands || !usages.has(entry.pid)));
        // Without command lines a row of this user's lacks usage only when its process ended between the listing and
        // the read (a `git` or `jq` in 2 of 10 listings), and no `ps` shows it either, so only other users are asked.
        const asked = commands ? missing : missing.filter((entry) => entry.uid !== ownUid());
        const uids = asked.flatMap((entry) => (entry.uid === null ? [] : [entry.uid]));
        const owners = uids.length === asked.length ? [...new Set(uids)] : [];
        const names = options.names === true && !commands;
        const tail = commands ? ",command=" : names ? ",comm=" : "";
        const columns = `pid=,rss=,time=${options.cpuPercent ? ",pcpu=" : ""}${tail}`;

        for (const [pid, rest] of psLinesFor(
            missing.map((entry) => entry.pid),
            columns,
            owners
        )) {
            const words = rest.trimStart().split(/\s+/);
            const fixed = options.cpuPercent ? 3 : 2;

            if (words.length < fixed) {
                continue;
            }

            const [rssKb = "", time = "", pcpu = ""] = words;
            const last = tail
                ? rest
                      .trimStart()
                      .replace(new RegExp(`^(\\S+\\s+){${fixed}}`), "")
                      .trimEnd()
                : "";
            const entry = byPid.get(pid);

            if (entry && commands) {
                entry.command ??= last;
            }

            if (names && last) {
                psNames.set(pid, last);
            }

            if (options.cpuPercent && !percents.has(pid) && Number.isFinite(Number.parseFloat(pcpu))) {
                percents.set(pid, Number.parseFloat(pcpu));
            }

            const usage = usages.has(pid) ? null : psUsage(pid, rssKb, time);

            if (usage) {
                usages.set(pid, usage);
            }
        }
    }

    return entries.map((entry) => {
        const percent = percents.get(entry.pid);
        return {
            ...entry,
            usage: usages.get(entry.pid) ?? null,
            ...(options.names ? { listedName: psNames.get(entry.pid) ?? readListedName(entry) } : {}),
            ...(percent !== undefined ? { cpuPercent: percent } : {}),
        };
    });
}

/**
 * A row as `ps -o pid=,ppid=,user=,state=,pcpu=,rss=,lstart=,command=` prints it ({@link PsRow}), built from what the
 * kernel, `/proc` or CIM answered. The start time keeps whole seconds, as `lstart` prints it, so a row read now and a
 * table read earlier agree on it; `rss` is in kilobytes.
 */
function psRowOf(entry: ProcessWithUsage): PsRow {
    return {
        pid: entry.pid,
        ppid: entry.ppid,
        user: entry.uid === null ? "" : (userName(entry.uid) ?? String(entry.uid)),
        stat: entry.usage?.running ? "R" : entry.state,
        cpu: entry.cpuPercent ?? 0,
        rss: Math.round((entry.usage?.rssBytes ?? 0) / 1024),
        startTime: entry.startMs === null ? null : new Date(Math.floor(entry.startMs / 1000) * 1000),
        command: entry.zombie ? zombieCommand(entry) : (entry.command ?? entry.name),
    };
}

/**
 * What `ps -o command=` prints for a zombie: `<defunct>` on macOS, `[comm] <defunct>` on Linux. A caller that matches
 * a command line (peer delivery looks for `claude`) must not take a dead process for a live one.
 */
function zombieCommand(entry: ProcessWithUsage): string {
    return processPlatform() === "darwin" ? "<defunct>" : `[${entry.name}] <defunct>`;
}

/** What only the setuid `ps` reads on macOS: another user's command line, CPU and memory. A zombie has none. */
function withheld(entry: ProcessWithUsage): boolean {
    return !entry.zombie && (entry.command === null || entry.usage === null);
}

/** The owners of `entries`, for `ps -u`; empty when one is unknown, which makes {@link psSelect} list every user. */
function ownersOf(entries: ProcessWithUsage[]): number[] {
    const uids = entries.flatMap((entry) => (entry.uid === null ? [] : [entry.uid]));
    return uids.length === entries.length ? [...new Set(uids)] : [];
}

/** A kernel-side reader answers here (libproc, `/proc`, CIM); elsewhere `ps` answers everything, as it always did. */
function kernelAnswers(): boolean {
    const platform = processPlatform();
    return platform === "linux" || platform === "win32" || darwinKernel();
}

/** A withheld entry's `ps` line as a row, or the kernel's own row when `ps` printed none for it. */
function rowWith(entry: ProcessWithUsage, line: string | undefined): PsRow {
    return (line === undefined ? null : parsePsLine(`${entry.pid} ${line}`)) ?? psRowOf(entry);
}

/**
 * The order `ps -ax` prints: on macOS the processes without a terminal first, then each terminal's in turn, each group
 * by ascending pid (matched row for row against `ps -axo` on 2026-11-10, 1,925 processes); elsewhere by pid.
 */
function psOrder(left: ProcessEntry, right: ProcessEntry): number {
    if (processPlatform() === "darwin") {
        const leftTty = left.tty ?? "";
        const rightTty = right.tty ?? "";

        if (leftTty !== rightTty) {
            return leftTty < rightTty ? -1 : 1;
        }
    }

    return left.pid - right.pid;
}

/**
 * The rows `ps -p <pids> -o pid=,ppid=,user=,state=,pcpu=,rss=,lstart=,command=` printed, keyed by pid. The kernel
 * answers for this user's processes (`/proc` and CIM for everyone's), so they cost no spawn; ONE `ps` reads the rows
 * the kernel withholds (another user's command line and usage). Where no kernel reader works, one `ps` per batch of
 * pids, as before. A pid that is gone is absent.
 */
export function readProcessRows(pids: number[]): Map<number, PsRow> {
    if (pids.length === 0) {
        return new Map();
    }

    if (!kernelAnswers()) {
        return batchPsInfo(pids);
    }

    const entries = readProcessesWithUsage(pids, { cpuPercent: true });
    const asked = entries.filter(withheld);
    const lines = psLinesFor(
        asked.map((entry) => entry.pid),
        PS_COLUMNS_SPEC,
        ownersOf(asked)
    );

    return new Map(entries.map((entry) => [entry.pid, rowWith(entry, lines.get(entry.pid))]));
}

/**
 * Every process as `ps -axo pid=,ppid=,user=,state=,pcpu=,rss=,lstart=,command=` printed it: the kernel table for
 * this user's processes, and ONE `ps` (bounded by `timeoutMs`) for the rows the kernel withholds. Where no kernel
 * reader works, the one whole-table `ps`, as before. Empty when that `ps` cannot be reached (logged).
 */
export async function listProcessRows(options: { timeoutMs?: number } = {}): Promise<PsRow[]> {
    if (!kernelAnswers()) {
        return listPsTable(options);
    }

    // `ps -ax` has no row for the kernel (pid 0), and keeps its own order, which the kernel table (newest first) does
    // not: a caller that takes the first match depends on it.
    const entries = listProcessesWithUsage({ cpuPercent: true })
        .filter((entry) => entry.pid > 0)
        .sort(psOrder);
    const asked = entries.filter(withheld);
    const lines = await psLinesForAsync(
        asked.map((entry) => entry.pid),
        PS_COLUMNS_SPEC,
        ownersOf(asked),
        options.timeoutMs ?? PS_DEADLINE_MS
    );

    return entries.map((entry) => rowWith(entry, lines.get(entry.pid)));
}

const userNames = new Map<number, string | null>();

/** The login name of `uid`, as `ps -o user=` prints it; null when the system has none (Windows, an unknown uid). */
export function userName(uid: number): string | null {
    const cached = userNames.get(uid);

    if (cached !== undefined) {
        return cached;
    }

    let name: string | null = null;

    if (processPlatform() === "darwin") {
        const entry = libSystem()?.getpwuid(uid);
        // `pw_name` is the first field of `struct passwd`: the pointer stored there, then the string it points to.
        const field = entry ? read.ptr(entry, 0) : 0;
        name = field ? new CString(field as Pointer).toString() : null;
    } else if (processPlatform() === "linux") {
        name = parsePasswd(readPasswd()).get(uid) ?? null;
    }

    // Bun builds userInfo().username from $USER or $LOGNAME ("unknown" without them), so it fills in only this user's
    // name, and only where the system database has none (Windows, a directory-service account).
    const own = userInfo();

    if (name === null && uid === own.uid && own.username !== "unknown") {
        name = own.username;
    }

    userNames.set(uid, name);
    return name;
}

function readPasswd(): string {
    try {
        return readFileSync("/etc/passwd", "utf8");
    } catch {
        return "";
    }
}

/** uid to name from an `/etc/passwd` body (`name:x:uid:gid:…`). */
export function parsePasswd(body: string): Map<number, string> {
    const names = new Map<number, string>();

    for (const line of body.split("\n")) {
        const [name, , uid] = line.split(":");

        if (name && uid !== undefined && /^\d+$/.test(uid) && !names.has(Number(uid))) {
            names.set(Number(uid), name);
        }
    }

    return names;
}

export { formatLstart, systemTimeZone } from "./process-basics";
/**
 * The `ps` and `lsof` helpers callers still need, reached through this module so that `ps.ts` stays private to the
 * process folder (lint rule `no-process-tool-spawn`). The batch readers among them have no kernel reader yet.
 */
export {
    batchCommandWithEnvironment,
    batchExecutables,
    batchOpenFileCounts,
    collectProcessTree,
    PS_BATCH_SIZE,
    PS_COLUMNS_SPEC,
    type PsListRow,
    type PsRow,
    parseCpuTime,
    processBasename,
} from "./ps";
