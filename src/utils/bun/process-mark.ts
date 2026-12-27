import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * One line per bun process of this repository: which script it runs, where, and for which agent session.
 *
 * A macOS crash report names a process only as `bun` with a pid: no script, no arguments, no folder. On 26 December
 * 2026 a bus error could not be given to a tool for that reason. The line is written at the start, because a process
 * that dies of a signal writes nothing at its end; `findProcessMark` (process-marks.ts) joins it to the report.
 *
 * The file is `<day>-processes.jsonl` in the logs of the user's REAL home, also for a process that runs on another
 * GENESIS_TOOLS_HOME: a test's or a bench's scratch home is gone when its crash is read. That home is in `store`.
 *
 * Only node:fs, node:os and node:path: this runs before every script and every test file.
 */
export interface ProcessMark {
    v: 1;
    pid: number;
    ppid: number;
    at: string;
    /** The script or the test file. */
    main: string;
    /** The arguments with every value hidden that is not a command word or a path ({@link shownArgs}). */
    args: string[];
    cwd: string;
    /** GENESIS_TOOLS_HOME, when the process does not use the default one. */
    store?: string;
    /** The agent session it ran for. */
    session?: string;
}

/** `DAY_LOG_KINDS.processes` in logger/day-logs.ts; repeated here so that this file imports nothing of the package. */
const DAY_FILE_SUFFIX = "-processes.jsonl";
// lint-rules-ignore: this runs before every bun process, and importing the identity module costs 30 ms there (measured 2026-12-27)
const SESSION_VARIABLES = ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "GROK_SESSION_ID"];
const COMMAND_WORD = /^[a-z][a-z-]{1,23}$/;
const PATH_WORD = /^(?:\/|\.{1,2}\/|~\/)|\.(?:ts|tsx|js|json|md|swift)$/;
const MARKED = Symbol.for("genesiscz.process-mark");

/**
 * The arguments that may stand in a log: up to two command words before the first flag, flag names without their
 * values, and paths. Everything else is `…`: it may be a token, a message or a name.
 */
export function shownArgs(args: readonly string[]): string[] {
    let words = 0;
    let flagSeen = false;

    return args.map((arg) => {
        if (arg.startsWith("-")) {
            flagSeen = true;
            const name = /^--?[A-Za-z][\w-]*/.exec(arg)?.[0] ?? "-";
            const shown = arg.startsWith("--") ? name : name.slice(0, 2);
            return shown.length < arg.length ? `${shown}…` : shown;
        }

        if (PATH_WORD.test(arg)) {
            return arg;
        }

        if (!flagSeen && words < 2 && COMMAND_WORD.test(arg)) {
            words += 1;
            return arg;
        }

        return "…";
    });
}

function localDay(date: Date): string {
    const two = (value: number) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** Writes this process's line once. It never throws and never blocks a start: a full disk only loses the line. */
export function markProcess({
    // lint-rules-ignore: the user's REAL home on purpose, and this file imports nothing of the package (see the top)
    dir = join(homedir(), ".genesis-tools", "logs"),
    platform = process.platform,
}: {
    dir?: string;
    platform?: NodeJS.Platform;
} = {}): void {
    // Crash reports to join exist on macOS only. A Worker shares its process's pid and line.
    if (platform !== "darwin" || !Bun.isMainThread || Reflect.get(globalThis, MARKED)) {
        return;
    }

    Reflect.set(globalThis, MARKED, true);
    try {
        const now = new Date();
        const store = process.env.GENESIS_TOOLS_HOME;
        const session = SESSION_VARIABLES.map((name) => process.env[name]?.trim()).find(Boolean);
        const mark: ProcessMark = {
            v: 1,
            pid: process.pid,
            ppid: process.ppid,
            at: now.toISOString(),
            main: Bun.main,
            args: shownArgs(process.argv.slice(2)),
            cwd: process.cwd(),
            ...(store ? { store } : {}),
            ...(session ? { session } : {}),
        };
        mkdirSync(dir, { recursive: true });
        // One append per line, so concurrent processes never interleave. For this user only: it names folders.
        // biome-ignore lint/style/noRestrictedGlobals: SafeJSON would load a parser before every script
        appendFileSync(join(dir, localDay(now) + DAY_FILE_SUFFIX), `${JSON.stringify(mark)}\n`, { mode: 0o600 });
    } catch {
        // Nothing may fail or print here: the script that starts has not run its first line yet.
    }
}
