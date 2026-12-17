import {
    closeSync,
    existsSync,
    fstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    readSync,
    statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { failureLogPath, failuresDir, isToolFailure } from "@genesiscz/utils/cli/failures/record";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatLocalDate } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { darwinKernel, processPlatform } from "@genesiscz/utils/process/os";
import { listProcessRows, readProcess, readProcessesWithUsage } from "@genesiscz/utils/process/processes";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { genesisToolsDir, toolDataDir } from "@genesiscz/utils/storage/root";

const log = logger.child({ component: "hub:dev-monitor" });

/**
 * One thing worth an agent's attention while it works on GenesisTools.app: a hang, a long stall, a
 * layout loop, a crash. `tools hub dev monitor` prints one line per event, so the Monitor tool wakes the
 * agent on each instead of the user finding a "not responding" banner first.
 */
export interface DevEvent {
    kind:
        | "wedge"
        | "spin"
        | "hang"
        | "stall"
        | "layout-loop"
        | "slow-main"
        | "jank"
        | "error"
        | "relay"
        | "crash"
        | "slow"
        | "storm"
        | "deadline";
    /** The time the source line carries ("01:46:40.479"), or the file's time for a crash or a hang file. */
    time: string;
    text: string;
    /** A file to read for the details: the hang sample, the stall stacks, the crash report. */
    file?: string;
    /** Events with one key inside a batch print as one line with a count (a timer that is slow every call). */
    key?: string;
    /** The duration, for the "max" of a collapsed line. */
    ms?: number;
}

export interface ClassifyOptions {
    /** A recovered stall shorter than this is left out. */
    minStallMs: number;
    /** A profiling line (`tools config profiling`) shorter than this is left out. */
    minProfileMs: number;
    /** A SLOW span on the main thread shorter than this is left out. */
    minSlowMainMs: number;
}

export const DEFAULT_CLASSIFY: ClassifyOptions = { minStallMs: 500, minSlowMainMs: 400, minProfileMs: 1000 };

const profilePattern = /^\[profile:([^\]]+)\] (.*?) (\d+(?:\.\d+)?)(ms|s)(?: trace=(\S+))?(?: pid=(\d+))?$/;

/**
 * A line of the day's profiling log as an event when it took at least `minProfileMs`: a timer inside a
 * `tools` command, or the `cli` line of a whole command run. Summary rows and `@` marks are not durations.
 */
export function classifyProfileLine(
    line: string,
    options: ClassifyOptions & { processNames?: ReadonlyMap<number, string> } = DEFAULT_CLASSIFY
): DevEvent | null {
    const match = line.match(profilePattern);

    if (!match || match[2].startsWith("@") || /^\s|── /.test(match[2])) {
        return null;
    }

    const ms = Number(match[3]) * (match[4] === "s" ? 1000 : 1);
    // A whole command run counts by its CPU, unless the app waits on it: a server or a watcher started from
    // a shell lives for minutes and costs little, and its wall time says nothing.
    const cpu = Number(match[2].match(/\bcpu=(\d+)ms\b/)?.[1] ?? Number.NaN);
    const appWaits = /\bcaller=app\b/.test(match[2]);
    const cost = match[1] === "cli" && Number.isFinite(cpu) && !appWaits ? cpu : ms;

    if (cost < options.minProfileMs) {
        return null;
    }

    const [, scope, label, , , trace, pid] = match;
    const duration = ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
    const who = pid ? ` [${options.processNames?.get(Number(pid)) ?? `pid ${pid}`}]` : "";
    return {
        kind: "slow",
        time: "",
        text: `${scope} ${label} ${duration}${trace ? ` trace=${trace}` : ""}${who}`.slice(0, 300),
        key: `${scope} ${label.replace(/\d+/g, "N")}${who}`,
        ms,
    };
}

/** A process a profile line names. */
export interface NamedProcess {
    pid: number;
    command: string;
}

/**
 * The command of each pid from the kernel, one small read per pid and no `ps`; a pid that is gone is absent. Every
 * polling pass with a slow timer started a `ps` of the whole table before (2026-11-10), in each session that ran the
 * monitor. Where the kernel reader does not work on macOS, one `ps` with a 1 s limit, as before.
 */
async function readNamedProcesses(pids: number[]): Promise<NamedProcess[]> {
    if (processPlatform() === "darwin" && !darwinKernel()) {
        return listProcessRows({ timeoutMs: 1000 });
    }

    if (processPlatform() === "win32") {
        // One process-table read for all pids; `readProcess` would start one PowerShell per pid.
        return readProcessesWithUsage(pids).map((entry) => ({ pid: entry.pid, command: entry.command ?? entry.name }));
    }

    return pids.flatMap((pid) => {
        const entry = readProcess(pid);
        return entry ? [{ pid, command: entry.command ?? entry.name }] : [];
    });
}

/** One read of the named processes for a polling pass, only when a qualifying timer names a PID. */
export async function classifyProfileLines({
    lines,
    options = DEFAULT_CLASSIFY,
    readProcesses = readNamedProcesses,
}: {
    lines: string[];
    options?: ClassifyOptions;
    readProcesses?: (pids: number[]) => Promise<NamedProcess[]>;
}): Promise<DevEvent[]> {
    const eligible = lines.filter((line) => classifyProfileLine(line, options) !== null);

    const pids = [...new Set(eligible.flatMap((line) => profilePattern.exec(line)?.[6] ?? []).map(Number))];

    if (pids.length === 0) {
        return eligible
            .map((line) => classifyProfileLine(line, options))
            .filter((event): event is DevEvent => event !== null);
    }

    const processNames = new Map(
        (await readProcesses(pids)).map((row) => [row.pid, `pid ${row.pid} ${shortCommand(row.command)}`])
    );
    return eligible
        .map((line) => classifyProfileLine(line, { ...options, processNames }))
        .filter((event): event is DevEvent => event !== null);
}

/** `bun …/src/hub/index.ts serve --x` and `gt-hub --preload … serve` both read `hub serve`. */
export function shortCommand(command: string): string {
    const words = command.split(/\s+/).filter((word) => !word.startsWith("--preload"));
    const entry = words.findIndex((word) => /\/src\/[^/]+\/index\.tsx?$/.test(word) || /\/tools$/.test(word));

    if (entry === -1) {
        return command.split("/").pop()?.slice(0, 60) ?? command.slice(0, 60);
    }

    const tool = words[entry].match(/\/src\/([^/]+)\/index\.tsx?$/)?.[1];
    const rest = words.slice(entry + 1);
    const firstOption = rest.findIndex((word) => word.startsWith("-"));
    const verbs = (firstOption === -1 ? rest : rest.slice(0, firstOption))
        .filter((word) => !word.includes("/"))
        .slice(0, 3);
    return [tool, ...verbs].filter(Boolean).join(" ");
}

const timePattern = /^\[(\d\d:\d\d:\d\d(?:\.\d+)?)\]\s*/;

/**
 * A perf log line as an event, or null for the routine ones (spans, marks, quick stalls). GenesisTools writes
 * app-perf.log; Genesis Markdown writes `~/.genesis/logs/perf.log`, its lines tagged after the time (`[md] mark …`),
 * and its hang samples go to `hangsDir`.
 */
export function classifyPerfLine(
    line: string,
    options: ClassifyOptions = DEFAULT_CLASSIFY,
    hangsDir = genesisToolsDir("logs", "hangs")
): DevEvent | null {
    const time = line.match(timePattern)?.[1] ?? "";
    const message = line.replace(timePattern, "");
    const tag = message.match(/^(\[[a-z-]+\])\s+/)?.[1] ?? "";
    const body = message.replace(/^\[[a-z-]+\]\s+/, "").replace(/^mark\s+/, "");
    const short = (text: string) => `${tag ? `${tag} ` : ""}${text.replace(/ recent=\[.*$/, "")}`.slice(0, 300);

    if (/WEDGED|main-stall ongoing/.test(body)) {
        return { kind: "wedge", time, text: short(body) };
    }

    // A burst of child processes (GenesisKit `SpawnMeter`): one blame per open note was 9,300 launches an hour.
    if (/^spawn\.storm /.test(body)) {
        const source = tag ? `${hangsDir}:${tag}` : hangsDir;
        return {
            kind: "storm",
            time,
            text: short(body),
            key: /^spawn\.storm ongoing\b/.test(body) ? `${source}:storm:ongoing` : undefined,
        };
    }

    const sampled = body.match(/main-(?:stall|spin) .*sampling to (\S+)/);
    if (sampled) {
        return { kind: "hang", time, text: short(body), file: join(hangsDir, sampled[1]) };
    }

    const stacks = body.match(/main-stall stacks .*→ (\S+)/);
    if (stacks) {
        return { kind: "hang", time, text: short(body), file: join(hangsDir, stacks[1]) };
    }

    // A main thread that never idles (an update loop) never delays a ping, so HangWatch reports it by CPU time.
    if (/^main-spin /.test(body)) {
        return { kind: "spin", time, text: short(body) };
    }

    const recovered = body.match(/main-stall recovered after (\d+)ms/);
    if (recovered) {
        return Number(recovered[1]) >= options.minStallMs ? { kind: "stall", time, text: short(body) } : null;
    }

    if (body.includes("layout.loop")) {
        return { kind: "layout-loop", time, text: short(body) };
    }

    const slowMain = body.match(/SLOW ([\d.]+)ms main\b/) ?? body.match(/main busy ([\d.]+) ms/);
    if (slowMain) {
        return Number(slowMain[1]) >= options.minSlowMainMs ? { kind: "slow-main", time, text: short(body) } : null;
    }

    const frames = body.match(/^frames \d+ dropped .* worst (\d+)ms/);
    if (frames) {
        return Number(frames[1]) >= options.minStallMs ? { kind: "jank", time, text: short(body) } : null;
    }

    if (/\b(failed|error|Error|crash)\b/.test(body) && !/\b0 failed\b/.test(body)) {
        return { kind: "error", time, text: short(body) };
    }

    return null;
}

/**
 * The relay journal's messages that say the relay is not doing its job, each matched from the start of the message
 * (LinkRelay.swift, LinkRelayJournal.swift, BrowserURL.swift), so a file name or a link inside another message never
 * matches.
 */
const RELAY_PROBLEMS = [
    /^[a-z][a-z ]* FAILED\b/,
    /^previous relay pid=\d+ ended without a clean exit/,
    /^this window face is older than the running relay/,
    /^no relay runs;/,
    /^not running after \d+ s;/,
    /^not in front:/,
    /^started a relay and stays in this instance/,
    /^(?:\S+ )?stays in this instance: no relay holds the lock/,
];

/** A link-relay.log line as an event: only what says the relay is not doing its job. */
export function classifyRelayLine(line: string): DevEvent | null {
    // "<time> pid=<pid> <role> <message>"
    const message = line.match(/^\S+\s+pid=\d+\s+\S+\s+(.*)$/)?.[1] ?? "";

    if (!RELAY_PROBLEMS.some((problem) => problem.test(message))) {
        return null;
    }

    const time = line.match(/T(\d\d:\d\d:\d\d)/)?.[1] ?? "";
    return { kind: "relay", time, text: line.replace(/^\S+\s+/, "").slice(0, 300) };
}

/** `git fetch origin` for `/usr/bin/git fetch origin --prune`: the program's name and its first two words that are no flag. */
export function shortChildCommand(command: readonly string[]): string {
    const [program = "", ...args] = command;
    const words = args.filter((word) => !word.startsWith("-")).slice(0, 2);
    return [basename(program), ...words].join(" ").slice(0, 80);
}

/**
 * A line of the failures log as an event when it is a command deadline (an `Executor` call that outlived its bound),
 * else null. No other failure kind becomes a live event: agents' usage errors alone would flood the stream.
 */
export function classifyFailureLine(line: string): DevEvent | null {
    let parsed: unknown;
    try {
        parsed = SafeJSON.parse(line, { strict: true });
    } catch (error) {
        log.debug({ error }, "dev monitor: a failures line that is not JSON");
        return null;
    }

    if (!isToolFailure(parsed) || parsed.kind !== "deadline" || !parsed.child) {
        return null;
    }

    const child = parsed.child;
    const short = shortChildCommand(child.command);
    const bound = child.defaulted
        ? "default"
        : (child.reason ?? (child.timeoutMs === 0 ? "no deadline" : "a bare bound"));
    return {
        kind: "deadline",
        time: new Date(parsed.at).toTimeString().slice(0, 8),
        text: `${short} killed after ${child.timeoutMs}ms (${bound}), run by tools ${parsed.command ?? parsed.tool}: ${toolCommand("genesis-tools logs show", parsed.id)}`,
        key: `deadline:${short}`,
    };
}

/** A hang capture the monitor counts: `hang-<stamp>.txt`; the daily pass stores an older one as `.txt.zst`. */
export function isHangCaptureName(name: string): boolean {
    return name.startsWith("hang-") && name.endsWith(".txt");
}

/**
 * A hang capture of a past window in either form: `hang-<stamp>.txt`, or the `hang-<stamp>.txt.zst` the daily pass
 * makes of one older than yesterday (`HANGS_PLAIN_DAYS`). Only for a summary: the live watcher keeps
 * {@link isHangCaptureName}, since a new `.zst` there is a compression, not a new hang.
 */
export function isStoredHangCaptureName(name: string): boolean {
    return isHangCaptureName(name) || (name.startsWith("hang-") && name.endsWith(".txt.zst"));
}

/** `hang-2026-11-10-210512.txt`: HangWatch.swift's local `yyyy-MM-dd-HHmmss` stamp, plain or `.zst`. */
const HANG_CAPTURE_STAMP = /^hang-(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})\.txt(?:\.zst)?$/;

/**
 * When a hang was captured, in ms: the local stamp in its name, or null for a name without one. The file's mtime
 * cannot say it for a `.zst`, which the daily pass writes days after the capture.
 */
export function hangCaptureTime(name: string): number | null {
    const stamp = HANG_CAPTURE_STAMP.exec(name);
    if (!stamp) {
        return null;
    }

    const [year, month, day, hour, minute, second] = stamp.slice(1).map(Number);
    return new Date(year, month - 1, day, hour, minute, second).getTime();
}

/** A macOS crash report of a Genesis app. */
export function isCrashReportName(name: string): boolean {
    return /^Genesis/.test(name) && /\.(ips|crash)$/.test(name);
}

/** The app and the exception of a macOS crash report (`.ips`): its first line is JSON, the rest a JSON body. */
export function describeCrash(path: string, text: string): DevEvent {
    const app = text.match(/"app_name"\s*:\s*"([^"]+)"/)?.[1] ?? basename(path).split("-")[0];
    const type = text.match(/"exception"\s*:\s*\{[^}]*"type"\s*:\s*"([^"]+)"/)?.[1];
    const signal = text.match(/"exception"\s*:\s*\{[^}]*"signal"\s*:\s*"([^"]+)"/)?.[1];
    const reason = text.match(/"termination"\s*:\s*\{[^}]*"indicator"\s*:\s*"([^"]+)"/)?.[1];
    const parts = [type, signal, reason].filter(Boolean).join(" ");
    return { kind: "crash", time: "", text: `${app} crashed${parts ? `: ${parts}` : ""}`, file: path };
}

export function formatEvent(event: DevEvent): string {
    return `[${event.time || new Date().toTimeString().slice(0, 8)}] ${event.kind} ${event.text}${event.file ? ` (${event.file})` : ""}`;
}

const TAIL_CHUNK_BYTES = 65_536;
const TAIL_PASS_BYTES = 16 * TAIL_CHUNK_BYTES;

/**
 * Reads what was appended to one text file since the last call, line by line; a rotated file starts over.
 * A path function follows a day-stamped log to the next day's file, from its start.
 */
export class TextTail {
    private offset: number;
    private partial = "";
    private decoder = new StringDecoder("utf8");
    private path: string;

    constructor(
        private readonly pathOf: string | (() => string),
        fromStart: boolean
    ) {
        this.path = this.current();
        this.offset = fromStart || !existsSync(this.path) ? 0 : statSync(this.path).size;
    }

    private current(): string {
        return typeof this.pathOf === "string" ? this.pathOf : this.pathOf();
    }

    read(): string[] {
        const now = this.current();

        if (now !== this.path) {
            this.path = now;
            this.offset = 0;
            this.partial = "";
            this.decoder = new StringDecoder("utf8");
        }

        if (!existsSync(this.path)) {
            return [];
        }

        const fd = openSync(this.path, "r");
        try {
            const size = fstatSync(fd).size;
            if (size < this.offset) {
                this.offset = 0;
                this.partial = "";
                this.decoder = new StringDecoder("utf8");
            }

            if (size === this.offset) {
                return [];
            }

            // 64 KB chunks, up to TAIL_PASS_BYTES per call: a replayed log drains in a few passes
            // instead of one chunk per polling interval, and one pass never holds the whole file.
            const buffer = Buffer.alloc(Math.min(TAIL_CHUNK_BYTES, size - this.offset));
            const lines: string[] = [];
            let budget = TAIL_PASS_BYTES;

            while (this.offset < size && budget > 0) {
                const bytes = readSync(fd, buffer, 0, Math.min(buffer.length, size - this.offset), this.offset);
                if (bytes === 0) {
                    break;
                }

                this.offset += bytes;
                budget -= bytes;
                const parts = (this.partial + this.decoder.write(buffer.subarray(0, bytes))).split("\n");
                this.partial = parts.pop() ?? "";
                for (const line of parts) {
                    if (line.length > 0) {
                        lines.push(line);
                    }
                }
            }

            return lines;
        } finally {
            closeSync(fd);
        }
    }
}

/** New files in a folder whose name passes `accept`, by name; the ones there at the start are not news. */
class FolderWatch {
    private seen: Set<string>;

    constructor(
        readonly dir: string,
        private readonly accept: (name: string) => boolean
    ) {
        this.seen = new Set(this.list());
    }

    private list(): string[] {
        if (!existsSync(this.dir)) {
            return [];
        }

        try {
            return readdirSync(this.dir).filter(this.accept);
        } catch (error) {
            log.debug({ dir: this.dir, error }, "dev monitor: folder not readable");
            return [];
        }
    }

    fresh(): string[] {
        const now = this.list().filter((name) => !this.seen.has(name));
        for (const name of now) {
            this.seen.add(name);
        }

        return now.map((name) => join(this.dir, name));
    }
}

export interface DevMonitorOptions extends ClassifyOptions {
    /** Override the watched paths, for an isolated monitor or fixture. */
    sources?: ReturnType<typeof devMonitorSources>;
    /** Replay what the logs already hold instead of starting at their end. */
    fromStart: boolean;
    /** How often the files are read. */
    intervalMs: number;
    /**
     * At most one batch per this many ms: events wait and go out together, so an agent running this under
     * the Monitor tool is woken once per batch, not once per line (Martin, 2026-10-08: default 10 s).
     * The first event after a quiet stretch goes out at once.
     */
    minDelayMs: number;
    signal: AbortSignal;
    emit: (events: DevEvent[]) => void;
}

/** Holds events until `minDelayMs` has passed since the last batch went out. */
export class EventBatcher {
    private pending: DevEvent[] = [];
    private lastFlush = Number.NEGATIVE_INFINITY;

    constructor(
        private readonly minDelayMs: number,
        private readonly emit: (events: DevEvent[]) => void
    ) {}

    add(event: DevEvent): void {
        this.pending.push(event);
    }

    /** Sends what waits when the delay has passed; returns how many went out. */
    flush(now: number): number {
        if (this.pending.length === 0 || now - this.lastFlush < this.minDelayMs) {
            return 0;
        }

        const batch = this.pending;
        this.pending = [];
        this.lastFlush = now;
        this.emit(collapse(batch));
        return batch.length;
    }
}

/** Events with one key share a count and any measured maximum; storm updates retain their latest state. */
export function collapse(events: DevEvent[]): DevEvent[] {
    const groups = new Map<string, DevEvent[]>();
    const result: DevEvent[] = [];

    for (const event of events) {
        if (!event.key) {
            result.push(event);
            continue;
        }

        const group = groups.get(event.key);

        if (group) {
            group.push(event);
            continue;
        }

        const fresh = [event];
        groups.set(event.key, fresh);
        result.push(event);
    }

    return result.map((event) => {
        const group = event.key ? groups.get(event.key) : undefined;

        if (!group || group.length === 1) {
            return event;
        }

        const latest = event.kind === "storm" ? group[group.length - 1] : event;
        const durations = group.flatMap((item) => (item.ms === undefined ? [] : [item.ms]));
        const maximum = durations.length > 0 ? `, max ${(Math.max(...durations) / 1000).toFixed(2)}s` : "";
        return { ...latest, text: `${latest.text} (×${group.length}${maximum})` };
    });
}

/** The files the monitor reads, for its start line and for tests. */
export function devMonitorSources() {
    return {
        perfLog: genesisToolsDir("logs", "app-perf.log"),
        /** Genesis and Genesis Markdown, which share GenesisKit's hang watcher and spawn meter. */
        genesisPerfLog: join(homedir(), ".genesis", "logs", "perf.log"),
        genesisHangs: join(homedir(), ".genesis", "logs", "hangs"),
        profileLog: () => genesisToolsDir("logs", `${formatLocalDate(new Date())}-profiling.log`),
        relayLog: genesisToolsDir("app", "link-relay.log"),
        hangs: genesisToolsDir("logs", "hangs"),
        crashes: join(homedir(), "Library", "Logs", "DiagnosticReports"),
        /** Today's failures log, resolved again on every read so the monitor follows it past midnight. */
        failuresLog: () => failureLogPath(formatLocalDate(new Date())),
        failuresDir: failuresDir(),
        /** When a monitor last ran, for the summary of what happened while none did. */
        state: toolDataDir("hub", "dev-monitor-state.json"),
    };
}

/** The monitor writes its state at most this often while it runs, and once more when it stops. */
const STATE_EVERY_MS = 60_000;

/** What the monitor keeps between runs: when one last ran. */
export interface MonitorState {
    lastRunAt: string;
}

/** The saved state, or null on a first run or a file that does not read. */
export function readMonitorState(path: string): MonitorState | null {
    if (!existsSync(path)) {
        return null;
    }

    try {
        const parsed: unknown = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });
        if (typeof parsed !== "object" || parsed === null || !("lastRunAt" in parsed)) {
            return null;
        }

        const at = parsed.lastRunAt;
        return typeof at === "string" && Number.isFinite(Date.parse(at)) ? { lastRunAt: at } : null;
    } catch (error) {
        log.debug({ error, path }, "dev monitor: the state file does not read");
        return null;
    }
}

export function writeMonitorState(path: string, at: Date): void {
    try {
        mkdirSync(dirname(path), { recursive: true });
        atomicWriteFileSync(path, `${SafeJSON.stringify({ lastRunAt: at.toISOString() } satisfies MonitorState)}\n`);
    } catch (error) {
        log.warn({ error, path }, "dev monitor: the state file was not written");
    }
}

/** Runs until `signal` aborts. Reads by interval: app-perf.log is written by several processes at once. */
export async function runDevMonitor(options: DevMonitorOptions): Promise<void> {
    const sources = options.sources ?? devMonitorSources();
    const perf = new TextTail(sources.perfLog, options.fromStart);
    const genesisPerf = new TextTail(sources.genesisPerfLog, options.fromStart);
    const relay = new TextTail(sources.relayLog, options.fromStart);
    const profile = new TextTail(sources.profileLog, options.fromStart);
    const crashes = new FolderWatch(sources.crashes, isCrashReportName);
    // Hang files are announced by their app-perf.log line already; a file with no line means the
    // process could not log any more, which is the case worth a separate event.
    // `.txt` only: the daily pass stores captures older than yesterday as `hang-….txt.zst`, which is not a new hang.
    const hangs = new FolderWatch(sources.hangs, isHangCaptureName);
    const genesisHangs = new FolderWatch(sources.genesisHangs, isHangCaptureName);
    const failures = new TextTail(sources.failuresLog, options.fromStart);
    let stateAt = Number.NEGATIVE_INFINITY;
    // The watermark is the start of the last completed read: everything written before it was read and emitted. The
    // time of the save would pass an event appended during the delay that no read has seen yet.
    let covered = new Date();
    const saveState = () => {
        stateAt = Date.now();
        writeMonitorState(sources.state, covered);
    };
    const announced = new Set<string>();
    const batcher = new EventBatcher(options.minDelayMs, options.emit);

    const readSources = async () => {
        const startedAt = new Date();

        for (const [tail, hangsDir, app] of [
            [perf, sources.hangs, ""],
            [genesisPerf, sources.genesisHangs, "Genesis: "],
        ] as const) {
            for (const line of tail.read()) {
                const event = classifyPerfLine(line, options, hangsDir);
                if (event) {
                    if (event.file) {
                        announced.add(event.file);
                    }

                    batcher.add({ ...event, text: app + event.text });
                }
            }
        }

        for (const event of await classifyProfileLines({ lines: profile.read(), options })) {
            batcher.add({ ...event, time: new Date().toTimeString().slice(0, 8) });
        }

        for (const line of relay.read()) {
            const event = classifyRelayLine(line);
            if (event) {
                batcher.add(event);
            }
        }

        for (const line of failures.read()) {
            const event = classifyFailureLine(line);
            if (event) {
                batcher.add(event);
            }
        }

        for (const path of [...hangs.fresh(), ...genesisHangs.fresh()]) {
            if (!announced.has(path)) {
                batcher.add({
                    kind: "hang",
                    time: "",
                    text: "a hang sample was written with no app-perf.log line",
                    file: path,
                });
            }
        }

        for (const path of crashes.fresh()) {
            try {
                batcher.add(describeCrash(path, await Bun.file(path).text()));
            } catch (error) {
                log.debug({ path, error }, "dev monitor: crash report not readable yet");
                batcher.add({ kind: "crash", time: "", text: `${basename(path)} written`, file: path });
            }
        }

        batcher.flush(Date.now());
        covered = startedAt;
    };

    while (!options.signal.aborted) {
        await readSources();

        if (Date.now() - stateAt >= STATE_EVERY_MS) {
            saveState();
        }

        try {
            await delay(options.intervalMs, undefined, { signal: options.signal });
        } catch (error) {
            if (!options.signal.aborted) {
                throw error;
            }
        }
    }

    // One last read drains what was written during the delay, so the saved watermark never passes an unread event.
    await readSources();
    // Events still waiting out the batch delay go out before the monitor stops.
    batcher.flush(Number.POSITIVE_INFINITY);
    saveState();
}
