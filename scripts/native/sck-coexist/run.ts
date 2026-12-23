#!/usr/bin/env bun
/**
 * Which step of a recorder's piece boundary ends ANOTHER app's ScreenCaptureKit stream?
 *
 *   bun scripts/native/sck-coexist/run.ts [--runs 5] [--arms A0,A1,...] [--gap 10] [--out DIR]
 *                                          [--ax-tool PATH] [--victims auto|direct|cmux] [--meetings-home DIR]
 *
 * Each run starts a victim (victim.swift: a 5 fps stream of the main display that prints how it ends), lets one arm
 * do its step, and counts the victim as killed when its stream stopped within 2 s after an aggressor step. The arms
 * run interleaved (A0, A1, ..., A0, A1, ...) with a gap between runs. The table, every run (runs.jsonl) and
 * summary.json go to --out. README.md beside this file has the arms, the setup and the results.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { withTimeout } from "@genesiscz/utils/async";
import { ui } from "@genesiscz/utils/cli/ui";
import { formatLocalDate } from "@genesiscz/utils/date";
import { readLinesSync } from "@genesiscz/utils/fs/read-lines";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { listDayLogs } from "@genesiscz/utils/logger/day-logs";
import { genesisAppLauncher, isRunningUnderGenesisApp } from "@genesiscz/utils/macos/genesis-app";
import { listProcesses } from "@genesiscz/utils/process/processes";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { formatTable } from "@genesiscz/utils/table";
import type { Socket } from "bun";

const HERE = import.meta.dir;
const REPO = resolve(HERE, "..", "..", "..");
/** A stop counts as caused by a step when it lands this long after it. */
const KILL_WINDOW_MS = 2000;
/** The runner sees a child's exit a little after the kernel did, so a stop may come first by this much. */
const EXIT_SLACK_MS = 300;
const WARM_UP_MS = 3000;
const WATCH_AFTER_MS = 3000;
const AX_PIECE_SEC = 5;
const COMPILE_TIMEOUT_MS = 180_000;
const START_TIMEOUT_MS = 15_000;
const AGGRESSOR_TIMEOUT_MS = 30_000;
/** A child's output is read this much longer than the child lives. */
const DRAIN_MS = 5000;
/** A victim or a child gets this long after SIGTERM, then SIGKILL and `KILL_WAIT_MS`. */
const STOP_WAIT_MS = 10_000;
const KILL_WAIT_MS = 5000;
const LAUNCHER_PATH_SUFFIX = "/GenesisTools.app/Contents/MacOS/GenesisTools";

interface Row {
    event: string;
    t: number;
    [key: string]: unknown;
}

interface Step {
    name: string;
    at: number;
}

type StopSignal = "SIGTERM" | "SIGKILL";

/** One victim stream, fed with the JSON lines its process prints. */
export class VictimRecord {
    readonly rows: Row[] = [];
    private waiters: Array<{ events: string[]; resolve: (row: Row | null) => void }> = [];

    constructor(
        readonly label: string,
        private readonly signal: (name: StopSignal) => void
    ) {}

    /** Ends the victim and sees its exit: SIGTERM, then SIGKILL. A victim that outlives both would share the next trial. */
    async stop(waits = { termMs: STOP_WAIT_MS, killMs: KILL_WAIT_MS }): Promise<void> {
        this.signal("SIGTERM");

        if (await this.first(["exit"], waits.termMs)) {
            return;
        }

        this.signal("SIGKILL");

        if (!(await this.first(["exit"], waits.killMs))) {
            throw new Error(`victim ${this.label} still runs after SIGKILL`);
        }
    }

    line(text: string): void {
        const row = parseRow(text);

        if (row) {
            this.add(row);
        }
    }

    exited(code: number | null): void {
        this.add({ event: "exit", t: Date.now(), code });
    }

    /** The first row of one of `events`, seen already or still to come; null at the deadline. */
    first(events: string[], timeoutMs: number): Promise<Row | null> {
        const seen = this.rows.find((row) => events.includes(row.event));

        if (seen) {
            return Promise.resolve(seen);
        }

        return new Promise((done) => {
            const waiter = {
                events,
                resolve: (row: Row | null) => {
                    clearTimeout(timer);
                    this.waiters = this.waiters.filter((one) => one !== waiter);
                    done(row);
                },
            };
            const timer = setTimeout(() => waiter.resolve(null), timeoutMs);
            this.waiters.push(waiter);
        });
    }

    private add(row: Row): void {
        this.rows.push(row);

        for (const waiter of [...this.waiters]) {
            if (waiter.events.includes(row.event)) {
                waiter.resolve(row);
            }
        }
    }
}

/** Where victims run. Their responsible process must differ from the aggressors' (the GenesisTools launcher). */
interface VictimHost {
    start(label: string, args: string[]): VictimRecord;
    close(): Promise<void>;
}

type VictimHostKind = "direct" | "cmux";

interface HostOptions {
    victim: string;
    runDir: string;
}

const VICTIM_HOSTS: Record<VictimHostKind, (options: HostOptions) => Promise<VictimHost>> = {
    /** Children of this runner: right when the runner itself runs from Terminal, not under the launcher. */
    direct: async ({ victim }) => {
        const children = new Set<ReturnType<typeof Bun.spawn>>();
        return {
            start(label, args) {
                const child = Bun.spawn([victim, "--label", label, ...args], { stdout: "pipe", stderr: "ignore" });
                children.add(child);
                const record = new VictimRecord(label, (name) => child.kill(name));
                void forEachLine(child.stdout, (text) => record.line(text));
                void child.exited.then((code) => {
                    children.delete(child);
                    record.exited(code);
                });
                return record;
            },
            async close() {
                await stopChildren(children);
            },
        };
    },
    /** A host process in a new cmux workspace: cmux, not the launcher, is then the victims' responsible process. */
    cmux: async ({ victim, runDir }) => {
        const cmux = Bun.which("cmux");

        if (!cmux) {
            throw new Error("--victims cmux needs the cmux CLI on PATH");
        }

        const token = crypto.randomUUID();
        const records = new Map<string, VictimRecord>();
        let peer: Socket<undefined> | null = null;
        let buffered = "";
        let hello: () => void = () => {};
        const helloSeen = new Promise<void>((done) => {
            hello = done;
        });
        let closed: () => void = () => {};
        const peerClosed = new Promise<void>((done) => {
            closed = done;
        });
        const server = Bun.listen<undefined>({
            hostname: "127.0.0.1",
            port: 0,
            socket: {
                data(socket, data) {
                    buffered += data.toString();
                    const lines = buffered.split("\n");
                    buffered = lines.pop() ?? "";

                    for (const text of lines) {
                        const message = parseMessage(text);

                        if (!message) {
                            continue;
                        }

                        if (message.op === "hello" && message.token === token) {
                            peer = socket;
                            hello();
                            continue;
                        }

                        if (socket !== peer) {
                            continue;
                        }

                        const record = records.get(String(message.label));

                        if (message.op === "line" && record) {
                            record.line(String(message.line));
                        } else if (message.op === "exit" && record) {
                            record.exited(typeof message.code === "number" ? message.code : null);
                        }
                    }
                },
                close(socket) {
                    if (socket === peer) {
                        closed();
                    }
                },
            },
        });
        const send = (message: Record<string, unknown>) => {
            peer?.write(`${SafeJSON.stringify(message)}\n`);
        };
        const command = [
            "exec",
            shellQuote(process.execPath),
            shellQuote(join(HERE, "run.ts")),
            "host",
            "--port",
            String(server.port),
            "--token",
            token,
            "--victim",
            shellQuote(victim),
            "2>>",
            shellQuote(join(runDir, "host.err")),
        ].join(" ");
        const created = await boundedRun({
            argv: [
                cmux,
                "workspace",
                "create",
                "--name",
                "sck-coexist victims",
                "--focus",
                "false",
                "--command",
                command,
            ],
            timeoutMs: 20_000,
        });
        const workspace = created.stdout.match(/workspace:\d+/)?.[0];

        if (created.code !== 0 || !workspace) {
            server.stop(true);
            throw new Error(`cmux new-workspace failed: ${created.stdout.trim()}`);
        }

        const ready =
            (await within(
                helloSeen.then(() => true),
                START_TIMEOUT_MS
            )) ?? false;

        if (!ready) {
            await boundedRun({ argv: [cmux, "close-workspace", "--workspace", workspace], timeoutMs: 10_000 });
            server.stop(true);
            throw new Error(`the victim host in cmux ${workspace} did not connect within ${START_TIMEOUT_MS} ms`);
        }

        return {
            start(label, args) {
                const record = new VictimRecord(label, (name) => send({ op: "signal", label, signal: name }));
                records.set(label, record);
                send({ op: "start", label, args });
                return record;
            },
            async close() {
                send({ op: "quit" });
                await within(peerClosed, STOP_WAIT_MS + KILL_WAIT_MS + 2000);
                await boundedRun({ argv: [cmux, "close-workspace", "--workspace", workspace], timeoutMs: 10_000 });
                server.stop(true);
            },
        };
    },
};

interface Binaries {
    victim: string;
    aggressor: string;
    axTool: string;
    /** The GenesisTools launcher in front of every aggressor ([] when this process already runs under it). */
    launcher: string[];
    /** Display ids from `ax-tool screens`, the primary first. */
    displays: number[];
}

interface ArmContext {
    runDir: string;
    label: string;
    bins: Binaries;
    victims: VictimHost;
    step(name: string, at?: number): void;
    rows(source: string, rows: Row[]): void;
}

interface Arm {
    what: string;
    /** Runs only when `--arms` names it (it needs a setup of its own, as A9's scratch home). */
    optIn?: boolean;
    /** How many displays it needs; the default selection leaves it out on a Mac with fewer. */
    displays?: number;
    /** Why the arm did not do all of its step, or null: a victim that survived half a step says nothing. */
    run(context: ArmContext): Promise<string | null>;
}

/** Pieces one A8 process rotates through after its first one. */
const AX_ROTATES = 5;
/** A9 records this many pieces of this length (`global.capture.pieceSec` of the scratch home), then stops. */
const MEETING_PIECES = 6;
const MEETING_PIECE_SEC = 10;
/** One `tools meetings` command of A9 (a start, a stop, a status) gets this long. */
const MEETING_COMMAND_MS = 60_000;
/** The scratch GENESIS_TOOLS_HOME that A9 records into (`--meetings-home`); the owner's store is never written. */
let meetingsHome: string | undefined;

/** The arms. */
const ARMS: Record<string, Arm> = {
    A0: {
        what: "control: no aggressor",
        run: async () => {
            await Bun.sleep(7000);
            return null;
        },
    },
    A1: { what: "ax-tool capture, stream", run: (context) => runAxTool(context, ["--frame-source", "stream"]) },
    A2: { what: "ax-tool capture, screenshot", run: (context) => runAxTool(context, ["--frame-source", "screenshot"]) },
    A3: {
        what: "ax-tool capture, stream, follow-focus",
        run: (context) => runAxTool(context, ["--frame-source", "stream", "--follow-focus"]),
    },
    A4: { what: "list shareable content, wait 3 s, exit", run: (context) => runAggressor(context, ["list"]) },
    A5: { what: "stream, stop, wait 5 s, exit", run: (context) => runAggressor(context, ["stop-then-exit"]) },
    A6: { what: "stream, exit without stop", run: (context) => runAggressor(context, ["exit-without-stop"]) },
    A7: { what: "-3805 control: a twin victim (same path) exits", run: runTwin },
    A8: {
        what: `ax-tool --until-stop, ${AX_ROTATES} rotates ${AX_PIECE_SEC} s apart, stop`,
        run: (context) => runAxTool(context, ["--frame-source", "stream", "--until-stop"], { rotates: AX_ROTATES }),
    },
    A9: {
        what: `tools meetings record, ${MEETING_PIECES} pieces of ${MEETING_PIECE_SEC} s, stop`,
        optIn: true,
        run: runMeetingsRecording,
    },
    A10: {
        what: "ax-tool capture, 2 display switches mid-piece",
        displays: 2,
        run: (context) => {
            const [primary, other] = context.bins.displays;
            return runAxTool(context, ["--frame-source", "stream", "--display-id", String(primary)], {
                switches: [other, primary],
            });
        },
    },
};

/**
 * `ax-tool capture` through the launcher with a meeting piece's flags (the argv of 2026-12-16, with 5 s pieces); stdin
 * stays open, since EOF would stop it. `switches`: displays to switch to through the control channel. `rotates`: with
 * `--until-stop`, pieces to rotate into, one each piece length, then a stop.
 */
async function runAxTool(
    context: ArmContext,
    extra: string[],
    plan: { switches?: number[]; rotates?: number } = {}
): Promise<string | null> {
    const switches = plan.switches ?? [];
    const rotates = plan.rotates ?? 0;
    const argv = [
        ...context.bins.launcher,
        context.bins.axTool,
        "capture",
        "--mode",
        "screen",
        "--duration",
        String(AX_PIECE_SEC),
        "--out",
        join(context.runDir, `${context.label}-ax-tool`),
        "--active-fps",
        "1",
        "--idle-fps",
        "0.1",
        "--threshold",
        "2",
        "--no-indicator",
        "--max-long-side",
        "2880",
        "--heartbeat-sec",
        "0",
        "--control-stdin",
        ...extra,
    ];
    context.step("spawn");
    const child = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const rows: Row[] = [];
    const seen = new Set<string>();
    let pieces = 0;
    let streamUp: () => void = () => {};
    const up = new Promise<boolean>((done) => {
        streamUp = () => done(true);
    });
    const drain = new AbortController();
    const onStderr = (text: string) => {
        const row = parseRow(text, Date.now());

        if (!row) {
            return;
        }

        if (row.event === "piece") {
            // One step per closed piece, and the row without its result: runs.jsonl keeps when, not what.
            const frames = (row.result as { data?: { frames?: unknown[] } } | undefined)?.data?.frames?.length ?? 0;
            rows.push({ event: "piece", t: row.t, out: row.out, frames });
            pieces += 1;
            context.step(`piece:${pieces}`, row.t);
            return;
        }

        rows.push(row);
        const name = row.event === "state" ? `state:${String(row.state)}` : row.event;

        if (name === "state:recording") {
            streamUp();
        }

        if (name === "frame" || name === "settings") {
            return;
        }

        if (name === "display-switch" || !seen.has(name)) {
            seen.add(name);
            context.step(name === "state:recording" ? "stream-up" : name);
        }
    };
    const stderr = forEachLine(child.stderr, onStderr, drain.signal);
    const stdoutLines: string[] = [];
    const stdout = forEachLine(child.stdout, (line) => stdoutLines.push(line), drain.signal);
    // A follow-focus switch, sent through the control channel 1.5 s apart once the stream is up.
    const switching = (async () => {
        if (!switches.length || !(await within(up, (AX_PIECE_SEC + 20) * 1000))) {
            return;
        }

        for (const displayId of switches) {
            await Bun.sleep(1500);
            context.step(`switch-sent:${displayId}`);
            child.stdin.write(`${SafeJSON.stringify({ cmd: "switch", displayId })}\n`);
            child.stdin.flush();
        }
    })();
    // Rotates one piece length apart once the stream is up, then a stop: the only way an --until-stop run ends.
    const rotating = (async () => {
        if (!rotates || !(await within(up, (AX_PIECE_SEC + 20) * 1000))) {
            return;
        }

        for (let index = 1; index <= rotates; index++) {
            await Bun.sleep(AX_PIECE_SEC * 1000);
            context.step(`rotate-sent:${index}`);
            const next = join(context.runDir, `${context.label}-ax-tool-${index + 1}`);
            child.stdin.write(`${SafeJSON.stringify({ cmd: "rotate", out: next })}\n`);
            child.stdin.flush();
        }

        await Bun.sleep(AX_PIECE_SEC * 1000);
        context.step("stop-sent");
        child.stdin.write(`${SafeJSON.stringify({ cmd: "stop" })}\n`);
        child.stdin.flush();
    })();
    const code = await within(child.exited, (AX_PIECE_SEC * (rotates + 1) + 30) * 1000);
    await switching;
    await rotating;

    if (code === null) {
        child.kill("SIGKILL");
        context.step("killed-at-deadline");
    }

    context.step("exit");
    child.stdin.end();
    await drainReaders(Promise.all([stderr, stdout]), drain);
    // The result has no `event`, so parseRow would drop it and every exit would read as not ok.
    const result = parseMessage(stdoutLines.join("\n"));
    const ok = result ? result.ok !== false : false;
    const endedEarly = (result?.data as { endedEarly?: string } | undefined)?.endedEarly;
    rows.push({ event: "exit", t: Date.now(), code, ok });
    context.rows("ax-tool", rows);
    return axToolFailure({ code, ok, endedEarly, rows, switches: switches.length, rotates });
}

/** Why an `ax-tool capture` arm did not do all of its step, from its exit, its result and its events. */
export function axToolFailure(run: {
    code: number | null;
    ok: boolean;
    endedEarly?: string;
    rows: Row[];
    switches: number;
    rotates: number;
}): string | null {
    if (run.code === null) {
        return "ax-tool outlived its deadline";
    }

    if (run.code !== 0 || !run.ok) {
        return `ax-tool failed (exit ${run.code})`;
    }

    if (run.endedEarly) {
        return `ax-tool ended early: ${run.endedEarly}`;
    }

    if (!run.rows.some((row) => row.event === "state" && row.state === "recording")) {
        return "the ax-tool stream never came up";
    }

    const switched = run.rows.filter((row) => row.event === "display-switch").length;

    if (switched < run.switches) {
        return `${switched} of ${run.switches} display switches happened`;
    }

    const rotated = run.rows.filter((row) => row.event === "piece").length;
    return rotated < run.rotates ? `${rotated} of ${run.rotates} rotates happened` : null;
}

/**
 * A real meetings recording of this checkout (`./tools`, so its code and its ax-tool run through the app launcher) in
 * the scratch home: `record start` on a new meeting, one step per piece folder it opens, then `record stop`. The
 * rows name every ax-tool capture process it ran and the capture path the recorder logged. It refuses to start while
 * the owner's own store records.
 */
async function runMeetingsRecording(context: ArmContext): Promise<string | null> {
    const home = meetingsHome;

    if (!home) {
        throw new Error("A9 records into a scratch home: pass --meetings-home <dir>");
    }

    const tools = join(REPO, "tools");
    const scratch = { ...process.env, GENESIS_TOOLS_HOME: home };
    const owner = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "GENESIS_TOOLS_HOME"));
    const meetings = (args: string[], env: Record<string, string | undefined>) =>
        boundedRun({ argv: [tools, "meetings", ...args], env, cwd: REPO, timeoutMs: MEETING_COMMAND_MS });
    const ownerStatus = parseMessage((await meetings(["record", "status", "--json"], owner)).stdout);

    if (ownerStatus?.running !== false) {
        throw new Error(
            `the owner's meetings store records now, or did not answer; A9 waits: ${SafeJSON.stringify(ownerStatus)}`
        );
    }

    const pieceSet = await meetings(["config", "set", "global.capture.pieceSec", String(MEETING_PIECE_SEC)], scratch);

    if (pieceSet.code !== 0) {
        throw new Error(`could not set the piece length in ${home}: ${pieceSet.stdout.slice(-400)}`);
    }

    const rows: Row[] = [];
    const startedAt = Date.now();
    context.step("record-start");
    const start = await meetings(
        [
            "record",
            "start",
            "--title",
            `sck-coexist ${context.label}`,
            "--project",
            "sck-coexist",
            "--display",
            "main",
            "-y",
        ],
        scratch
    );
    rows.push({ event: "record-start", t: Date.now(), code: start.code, output: start.stdout.trim().slice(-300) });

    if (start.code !== 0) {
        context.rows("meetings", rows);
        throw new Error(`record start failed in ${home}: ${start.stdout.slice(-600)}`);
    }

    // The piece folders (`<meeting>/.piece/d<display>-<n>`) and the ax-tool processes, sampled until the 6th piece ends.
    const seenPieces = new Set<string>();
    const newPieces = pieceWatcher(genesisToolsDirIn(home, "meetings"));
    const seenProcesses = new Set<number>();
    const deadline = startedAt + (MEETING_PIECES * MEETING_PIECE_SEC + 45) * 1000;
    let lastPieceAt: number | null = null;

    while (Date.now() < deadline) {
        for (const name of newPieces()) {
            if (!seenPieces.has(name)) {
                seenPieces.add(name);
                lastPieceAt = Date.now();
                rows.push({ event: "piece", t: lastPieceAt, folder: name });
                context.step(`piece:${seenPieces.size}`, lastPieceAt);
            }
        }

        for (const entry of axToolCaptures()) {
            if (!seenProcesses.has(entry.pid)) {
                seenProcesses.add(entry.pid);
                rows.push({ event: "ax-tool", t: Date.now(), ...entry });
            }
        }

        if (seenPieces.size >= MEETING_PIECES && lastPieceAt !== null) {
            if (Date.now() - lastPieceAt >= MEETING_PIECE_SEC * 1000) {
                break;
            }
        }

        await Bun.sleep(250);
    }

    if (seenPieces.size < MEETING_PIECES) {
        context.step("pieces-deadline");
    }

    context.step("stop-sent");
    const stop = await meetings(["record", "stop"], scratch);
    context.step("exit");
    rows.push({ event: "record-stop", t: Date.now(), code: stop.code, output: stop.stdout.trim().slice(-300) });
    rows.push({ event: "path", t: Date.now(), ...capturePath(home, startedAt) });
    rows.push({ event: "exit", t: Date.now(), code: stop.code, ok: start.code === 0 && stop.code === 0 });
    context.rows("meetings", rows);

    if (stop.code !== 0) {
        return `record stop failed (exit ${stop.code})`;
    }

    return seenPieces.size < MEETING_PIECES ? `${seenPieces.size} of ${MEETING_PIECES} pieces appeared` : null;
}

/** The piece folders that appear from now on: a reused scratch home still holds those of earlier recordings. */
export function pieceWatcher(root: string): () => string[] {
    const earlier = new Set(pieceFolders(root));
    return () => pieceFolders(root).filter((folder) => !earlier.has(folder));
}

/** The open piece folders of every recording in a meetings store (`<meeting>/.piece/d<display>-<n>`). */
function pieceFolders(root: string): string[] {
    if (!existsSync(root)) {
        return [];
    }

    const found: string[] = [];
    const walk = (dir: string, depth: number) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (!entry.isDirectory()) {
                continue;
            }

            if (entry.name === ".piece") {
                const pieces = readdirSync(join(dir, entry.name)).filter((name) => /^d\d+-\d+$/.test(name));
                found.push(...pieces.map((name) => `${dir.slice(root.length + 1)}/${name}`));
            } else if (depth < 3) {
                walk(join(dir, entry.name), depth + 1);
            }
        }
    };
    walk(root, 0);
    return found.sort((a, b) => Number(a.split("-").at(-1)) - Number(b.split("-").at(-1)));
}

/**
 * The `ax-tool capture` processes now: each with its parent and kernel name, because the app launcher that starts
 * ax-tool carries the same command line, and whether it keeps its stream across pieces.
 */
function axToolCaptures(): Array<{ pid: number; ppid: number; name: string; untilStop: boolean }> {
    return listProcesses({ commands: true })
        .filter((entry) => /ax-tool\S*\s+capture\b/.test(entry.command ?? ""))
        .map((entry) => ({
            pid: entry.pid,
            ppid: entry.ppid,
            name: entry.name,
            untilStop: (entry.command ?? "").includes("--until-stop"),
        }));
}

/** The capture path the scratch home's recorder logged since `since` (`screen-recorder-session`). */
export function capturePath(home: string, since: number): { path: string } {
    const from = formatLocalDate(new Date(since));
    // Oldest first: a run that crossed midnight logged the line on the earlier day.
    const days = listDayLogs({ dir: genesisToolsDirIn(home, "logs") })
        .filter((file) => file.day >= from)
        .reverse();

    if (!days.length) {
        return { path: "no log" };
    }

    let path = "not logged";

    for (const file of days) {
        for (const line of readLinesSync(file.path)) {
            const row = parseMessage(line);
            const at = typeof row?.time === "number" ? row.time : Date.parse(String(row?.time ?? ""));
            const message = typeof row?.msg === "string" ? row.msg : "";

            if (at >= since && message.startsWith("one capture process per ")) {
                path = message;
            }
        }
    }

    return { path };
}

/** aggressor.swift through the launcher; its own JSON lines carry the step times. */
async function runAggressor(context: ArmContext, args: string[]): Promise<string | null> {
    context.step("spawn");
    const rows: Row[] = [];
    const { code } = await boundedRun({
        argv: [...context.bins.launcher, context.bins.aggressor, ...args],
        timeoutMs: AGGRESSOR_TIMEOUT_MS,
        onLine: (text) => {
            const row = parseRow(text);

            if (!row) {
                return;
            }

            rows.push(row);

            if (row.event !== "spawned") {
                context.step(row.event === "exiting" ? "exit" : row.event, row.t);
            }
        },
    });
    const failure = aggressorFailure(code, rows);
    rows.push({ event: "exit", t: Date.now(), code });
    context.rows("aggressor", rows);
    return failure;
}

/** Why an aggressor did not do all of its step, from its exit and its lines. */
export function aggressorFailure(code: number | null, rows: Row[]): string | null {
    if (code === null) {
        return "the aggressor outlived its deadline";
    }

    const has = (event: string) => rows.some((row) => row.event === event);

    if (code !== 0 || has("failed") || !has("exiting")) {
        return `the aggressor failed (exit ${code})`;
    }

    return has("own-stream-stopped") ? "the aggressor's own stream ended early" : null;
}

/** The old -3805 rule: a second victim from the SAME path and responsible process streams 5 s and exits. */
async function runTwin(context: ArmContext): Promise<string | null> {
    context.step("twin-spawn");
    const twin = context.victims.start(`${context.label}-twin`, ["--seconds", "5"]);
    let failure: string | null = null;

    for (const [event, name] of [
        ["started", "twin-started"],
        ["ending", "stop"],
        ["ended", "exit"],
    ] as const) {
        const row = await twin.first([event, "failed", "stopped", "exit"], START_TIMEOUT_MS);

        if (!row || row.event !== event) {
            failure = `the twin did not reach "${event}"`;
            context.step(`twin-${row?.event ?? "silent"}`, row?.t);
            break;
        }

        context.step(name, row.t);
    }

    if (!(await twin.first(["exit"], 5000))) {
        failure ??= "the twin did not exit";
        await twin.stop();
    }

    context.rows(
        "twin",
        twin.rows.filter((row) => row.event !== "frame")
    );
    return failure;
}

interface RunRecord {
    round: number;
    arm: string;
    label: string;
    victimStartedAt: number | null;
    victimResponsible: string;
    steps: Step[];
    killed: boolean;
    /** The arm did not finish its step and the victim survived, so the run counts as neither. */
    invalid: string | null;
    stoppedAt: number | null;
    code: number | null;
    message: string | null;
    followed: string | null;
    lagMs: number | null;
    /** One-second ticks with no frame after the first aggressor step (a stall without a stop). */
    emptyTicks: number;
    victimRows: Row[];
    aggressorRows: Record<string, Row[]>;
}

/** The step a stop followed: the latest step at most KILL_WINDOW_MS before it (or a little after, for an exit). */
export function attributeStop(steps: Step[], stoppedAt: number): { step: string; lagMs: number } | null {
    const candidates = steps
        .filter((step) => {
            // Only an exit is observed late; every other step must come before the stop.
            const slack = step.name === "exit" ? EXIT_SLACK_MS : 0;
            return step.at <= stoppedAt + slack && stoppedAt - step.at <= KILL_WINDOW_MS;
        })
        .sort((a, b) => b.at - a.at);
    const before = candidates.find((step) => step.at <= stoppedAt) ?? candidates.at(-1);
    return before ? { step: before.name, lagMs: stoppedAt - before.at } : null;
}

async function measureOnce(options: {
    round: number;
    armId: string;
    runDir: string;
    bins: Binaries;
    victims: VictimHost;
}): Promise<RunRecord> {
    const { round, armId, runDir, bins, victims } = options;
    const label = `r${round}-${armId}`;
    const steps: Step[] = [];
    const aggressorRows: Record<string, Row[]> = {};
    const victim = victims.start(label, []);
    const started = await victim.first(["started", "failed", "exit"], START_TIMEOUT_MS);

    if (started?.event !== "started") {
        await victim.stop();
        throw new Error(`victim ${label} did not start: ${SafeJSON.stringify(started ?? "no line")}`);
    }

    const responsible = String(started.responsiblePath ?? "");

    if (responsible.endsWith(LAUNCHER_PATH_SUFFIX)) {
        await victim.stop();
        throw new Error(
            `victim ${label} runs under the GenesisTools launcher (${responsible}), as the aggressors do; ` +
                "start the runner from Terminal or pass --victims cmux"
        );
    }

    await Bun.sleep(WARM_UP_MS);
    const failure = await ARMS[armId].run({
        runDir,
        label,
        bins,
        victims,
        step: (name, at) => steps.push({ name, at: at ?? Date.now() }),
        rows: (source, rows) => {
            aggressorRows[source] = rows;
        },
    });
    await Bun.sleep(WATCH_AFTER_MS);
    await victim.stop();

    const stopped = victim.rows.find((row) => row.event === "stopped");
    const firstStep = steps[0]?.at ?? Number.POSITIVE_INFINITY;
    const attributed = stopped ? attributeStop(steps, stopped.t) : null;
    return {
        round,
        arm: armId,
        label,
        victimStartedAt: started.t,
        victimResponsible: responsible,
        steps,
        killed: Boolean(stopped),
        invalid: stopped ? null : failure,
        stoppedAt: stopped?.t ?? null,
        code: typeof stopped?.code === "number" ? stopped.code : null,
        message: typeof stopped?.message === "string" ? stopped.message : null,
        followed: attributed?.step ?? null,
        lagMs: attributed?.lagMs ?? null,
        emptyTicks: victim.rows.filter((row) => row.event === "frame" && row.t > firstStep && row.frames === 0).length,
        victimRows: victim.rows.filter((row) => row.event !== "frame"),
        aggressorRows,
    };
}

/** Another `ax-tool capture` would lose its stream to these arms, and would muddle the count. */
function foreignCaptures(): string[] {
    return listProcesses({ commands: true })
        .filter((entry) => entry.pid !== process.pid && /ax-tool\S*\s+capture\b/.test(entry.command ?? ""))
        .map((entry) => `${entry.pid} ${(entry.command ?? "").slice(0, 120)}`);
}

export function summarize(
    records: Array<Pick<RunRecord, "arm" | "killed" | "invalid" | "followed" | "code" | "lagMs">>,
    armIds: string[]
): string[][] {
    return armIds.map((armId) => {
        const all = records.filter((record) => record.arm === armId);
        const runs = all.filter((record) => !record.invalid);
        const killed = runs.filter((record) => record.killed);
        const followed = countBy(killed.map((record) => record.followed ?? "no step within 2 s"));
        const codes = countBy(killed.map((record) => String(record.code ?? "?")));
        const lags = killed.flatMap((record) => (record.lagMs === null ? [] : [record.lagMs]));
        return [
            armId,
            ARMS[armId].what,
            String(runs.length),
            String(killed.length),
            String(all.length - runs.length),
            followed || "-",
            codes || "-",
            lags.length ? `${Math.min(...lags)}..${Math.max(...lags)}` : "-",
        ];
    });
}

function countBy(values: string[]): string {
    const counts = new Map<string, number>();

    for (const value of values) {
        counts.set(value, (counts.get(value) ?? 0) + 1);
    }

    return [...counts].map(([value, count]) => `${value} ${count}`).join(", ");
}

/** The arms a run without `--arms` takes on a Mac with this many displays. */
export function defaultArms(displays: number): string[] {
    return Object.keys(ARMS).filter((arm) => !ARMS[arm].optIn && (ARMS[arm].displays ?? 1) <= displays);
}

/** The arms of one batch on a Mac with this many displays, or why the batch cannot run at all. */
export function selectArms(named: string[] | undefined, displays: number): { arms: string[] } | { problem: string } {
    if (displays < 1) {
        return { problem: "could not list the displays: `ax-tool screens` failed or named none" };
    }

    if (named?.includes("A10") && displays < 2) {
        return { problem: "A10 switches between two displays; this Mac shows one" };
    }

    return { arms: named ?? defaultArms(displays) };
}

async function readDisplays(axTool: string): Promise<number[]> {
    const listed = parseMessage((await boundedRun({ argv: [axTool, "screens"], timeoutMs: 15_000 })).stdout);
    const screens = Array.isArray(listed?.screens) ? listed.screens : [];
    return screens
        .flatMap((screen: unknown) => {
            const row = screen && typeof screen === "object" ? Object.fromEntries(Object.entries(screen)) : {};
            return typeof row.displayID === "number" ? [{ id: row.displayID, primary: row.isPrimary === true }] : [];
        })
        .sort((a, b) => Number(b.primary) - Number(a.primary))
        .map((screen) => screen.id);
}

async function compile(source: string, target: string): Promise<void> {
    const result = await boundedRun({
        argv: ["swiftc", "-O", "-swift-version", "5", join(HERE, source), "-o", target],
        timeoutMs: COMPILE_TIMEOUT_MS,
    });

    if (result.code !== 0) {
        throw new Error(`swiftc ${source} failed: ${result.stdout.slice(-800)}`);
    }
}

async function main(): Promise<number> {
    const { values } = parseArgs({
        args: process.argv.slice(2),
        options: {
            runs: { type: "string", default: "5" },
            arms: { type: "string" },
            gap: { type: "string", default: "10" },
            out: { type: "string" },
            "ax-tool": { type: "string" },
            victims: { type: "string", default: "auto" },
            "meetings-home": { type: "string" },
        },
    });
    const runs = Number(values.runs);
    const gapMs = Number(values.gap) * 1000;
    const named = values.arms?.split(",").map((arm) => arm.trim().toUpperCase());
    const unknown = (named ?? []).filter((arm) => !(arm in ARMS));

    if (!Number.isInteger(runs) || runs < 1 || !Number.isFinite(gapMs) || gapMs < 0 || unknown.length) {
        ui.err(`usage: run.ts [--runs N] [--arms ${Object.keys(ARMS).join(",")}] [--gap S] [--out DIR]`);
        return 64;
    }

    if (named?.includes("A9") && !values["meetings-home"]) {
        ui.err("A9 records a real meeting: pass --meetings-home <scratch GENESIS_TOOLS_HOME>");
        return 64;
    }

    meetingsHome = values["meetings-home"] ? resolve(values["meetings-home"]) : undefined;
    const kind = values.victims === "auto" ? (isRunningUnderGenesisApp() ? "cmux" : "direct") : values.victims;

    if (kind !== "direct" && kind !== "cmux") {
        ui.err("--victims is auto, direct or cmux");
        return 64;
    }

    const busy = foreignCaptures();

    if (busy.length) {
        ui.err(`another ax-tool capture runs; these arms would end its stream:\n${busy.join("\n")}`);
        return 1;
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const runDir = resolve(values.out ?? join(tmpdir(), "sck-coexist", stamp));
    mkdirSync(join(runDir, "bin"), { recursive: true });
    const launcher = genesisAppLauncher();
    const axTool = resolve(values["ax-tool"] ?? join(REPO, "native", "ax-tool", ".build", "release", "ax-tool"));
    const bins: Binaries = {
        victim: join(runDir, "bin", "victim"),
        aggressor: join(runDir, "bin", "aggressor"),
        axTool,
        launcher: launcher ? [launcher] : [],
        displays: await readDisplays(axTool),
    };
    const selection = selectArms(named, bins.displays.length);

    if ("problem" in selection) {
        ui.err(selection.problem);
        return 1;
    }

    const armIds = selection.arms;

    ui.info(`compiling the victim and the aggressor into ${join(runDir, "bin")}`);
    await Promise.all([compile("victim.swift", bins.victim), compile("aggressor.swift", bins.aggressor)]);
    ui.kv("out", runDir);
    ui.kv("victims", kind);
    ui.kv("launcher", bins.launcher[0] ?? "none (this process runs under it)");
    ui.kv("ax-tool", bins.axTool);

    const victims = await VICTIM_HOSTS[kind]({ victim: bins.victim, runDir });
    const records: RunRecord[] = [];
    const startedAt = Date.now();
    let aborted: string | null = null;

    try {
        for (let round = 1; round <= runs && !aborted; round++) {
            for (const armId of armIds) {
                const busyNow = foreignCaptures();

                if (busyNow.length) {
                    aborted = `another ax-tool capture started: ${busyNow.join("; ")}`;
                    break;
                }

                const record = await measureOnce({ round, armId, runDir, bins, victims });
                records.push(record);
                appendFileSync(join(runDir, "runs.jsonl"), `${SafeJSON.stringify(record)}\n`);
                const verdict = record.killed
                    ? `KILLED code=${record.code} after ${record.followed ?? "no step"} (+${record.lagMs ?? "?"} ms)`
                    : record.invalid
                      ? `INVALID: ${record.invalid}`
                      : "alive";
                ui.raw(`${record.label.padEnd(8)} ${ARMS[armId].what.padEnd(46)} ${verdict}`);

                if (records.length < runs * armIds.length) {
                    await Bun.sleep(gapMs);
                }
            }
        }
    } finally {
        await victims.close();
    }

    const table = summarize(records, armIds);
    const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
    writeFileSync(
        join(runDir, "summary.json"),
        SafeJSON.stringify({ armIds, runs, gapMs, elapsedSec, victims: kind, aborted, table }, null, 2)
    );
    out.println(formatTable(table, ["ARM", "WHAT", "RUNS", "KILLED", "INVALID", "FOLLOWED STEP", "CODES", "LAG MS"]));
    out.println(`${records.length} runs in ${elapsedSec} s; runs.jsonl and summary.json in ${runDir}`);

    if (aborted) {
        ui.err(aborted);
        return 1;
    }

    return 0;
}

/** `run.ts host`: runs in the cmux workspace and starts victims on the runner's request, nothing else. */
async function host(): Promise<number> {
    const { values } = parseArgs({
        args: process.argv.slice(3),
        options: {
            port: { type: "string" },
            token: { type: "string" },
            victim: { type: "string" },
        },
    });

    if (!values.port || !values.token || !values.victim) {
        return 64;
    }

    const victim = values.victim;
    const children = new Map<string, ReturnType<typeof Bun.spawn>>();
    let buffered = "";
    let finished: () => void = () => {};
    const done = new Promise<void>((resolveDone) => {
        finished = resolveDone;
    });
    const stopAll = () => {
        void stopChildren(children.values()).then(finished);
    };
    const socket = await Bun.connect<undefined>({
        hostname: "127.0.0.1",
        port: Number(values.port),
        socket: {
            data(_socket, data) {
                buffered += data.toString();
                const lines = buffered.split("\n");
                buffered = lines.pop() ?? "";

                for (const text of lines) {
                    const message = parseMessage(text);
                    const label = String(message?.label ?? "");

                    if (message?.op === "start" && Array.isArray(message.args)) {
                        const child = Bun.spawn([victim, "--label", label, ...message.args.map(String)], {
                            stdout: "pipe",
                            stderr: "ignore",
                        });
                        children.set(label, child);
                        void forEachLine(child.stdout, (line) => send({ op: "line", label, line })).then(async () => {
                            send({ op: "exit", label, code: await child.exited });
                            children.delete(label);
                        });
                    } else if (message?.op === "signal") {
                        children.get(label)?.kill(message.signal === "SIGKILL" ? "SIGKILL" : "SIGTERM");
                    } else if (message?.op === "quit") {
                        stopAll();
                    }
                }
            },
            close: stopAll,
        },
    });
    const send = (message: Record<string, unknown>) => {
        socket.write(`${SafeJSON.stringify(message)}\n`);
    };
    send({ op: "hello", token: values.token, pid: process.pid });
    await done;
    await Bun.sleep(500);
    socket.end();
    return 0;
}

function parseRow(text: string, receivedAt?: number): Row | null {
    const value = parseMessage(text);

    if (!value || typeof value.event !== "string") {
        return null;
    }

    const t = typeof value.t === "number" ? value.t : (receivedAt ?? Date.now());
    return { ...value, event: value.event, t };
}

function parseMessage(text: string): Record<string, unknown> | null {
    const trimmed = text.trim();

    if (!trimmed.startsWith("{")) {
        return null;
    }

    try {
        const value: unknown = SafeJSON.parse(trimmed, { strict: true });
        return value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value))
            : null;
    } catch {
        return null;
    }
}

async function forEachLine(
    stream: ReadableStream<Uint8Array>,
    onLine: (text: string) => void,
    stop?: AbortSignal
): Promise<void> {
    const decoder = new TextDecoder();
    const reader = stream.getReader();
    let buffered = "";
    stop?.addEventListener("abort", () => void reader.cancel(), { once: true });

    for (;;) {
        const { done, value } = await reader.read();

        if (done) {
            break;
        }

        buffered += decoder.decode(value, { stream: true });
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";

        for (const line of lines) {
            onLine(line);
        }
    }

    if (buffered) {
        onLine(buffered);
    }
}

/** Waits `drainMs` for the readers of an ended child, then stops them: a process it started can hold a pipe open. */
async function drainReaders(readers: Promise<unknown>, stop: AbortController, drainMs = DRAIN_MS): Promise<void> {
    const done = await within(
        readers.then(() => true),
        drainMs
    );

    if (!done) {
        stop.abort();
        await readers;
    }
}

export async function boundedRun(options: {
    argv: string[];
    timeoutMs: number;
    drainMs?: number;
    env?: Record<string, string | undefined>;
    cwd?: string;
    onLine?: (text: string) => void;
}): Promise<{ code: number | null; stdout: string }> {
    const child = Bun.spawn(options.argv, { stdout: "pipe", stderr: "pipe", env: options.env, cwd: options.cwd });
    const stop = new AbortController();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const readers = Promise.all([
        forEachLine(
            child.stdout,
            (line) => {
                stdout.push(line);
                options.onLine?.(line);
            },
            stop.signal
        ),
        forEachLine(child.stderr, (line) => stderr.push(line), stop.signal),
    ]);
    const code = await within(child.exited, options.timeoutMs);

    if (code === null) {
        child.kill("SIGKILL");
    }

    await drainReaders(readers, stop, options.drainMs);
    return { code, stdout: [...stdout, ...stderr].join("\n") };
}

async function stopChildren(children: Iterable<ReturnType<typeof Bun.spawn>>): Promise<void> {
    await Promise.all(
        [...children].map(async (child) => {
            child.kill("SIGTERM");

            if ((await within(child.exited, STOP_WAIT_MS)) === null) {
                child.kill("SIGKILL");
                await within(child.exited, KILL_WAIT_MS);
            }
        })
    );
}

/** `promise`, or null when it has not settled within `ms`; no timer outlives it (a race with Bun.sleep keeps the process up). */
function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
    return withTimeout<T | null>(promise, ms).catch(() => null);
}

function shellQuote(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`;
}

if (import.meta.main) {
    process.exitCode = process.argv[2] === "host" ? await host() : await main();
}
