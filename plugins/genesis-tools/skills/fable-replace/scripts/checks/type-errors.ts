/**
 * fable-replace — THE TYPE ERRORS THAT A RUN ADDED.
 *
 * The compiler runs once per tsconfig of the written files. Its errors are compared with the record of the last
 * complete check of that tsconfig, so an old error is not reported again. Without a verdict (no compiler, a crash, a
 * timeout, a written file that the tsconfig leaves out) the answer says `unknown`, and nothing is recorded.
 *
 * The old files are never put back to measure the state before: other sessions work in the same checkout.
 *
 * This file also holds what the two checks after the write share: the process group with a deadline and the walk
 * up to the git root.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { journalHome } from "../journal";
import { displayPath } from "../move-imports-shared";
import type { AfterWriteInput, TypeCheckResult, TypeProblem } from "./types";

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_OUTPUT_CHARS = 16 * 1024 * 1024;
/** How long the pipes of an ended command may stay open: a process it left behind holds them for ever. */
const PIPE_GRACE_MS = 1000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const TS_FILE_RE = /\.[cm]?tsx?$/;
const DIAGNOSTIC_RE = /^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/;
const GLOBAL_DIAGNOSTIC_RE = /^error (TS\d+): (.*)$/;

export interface GroupRun {
    /** stdout and stderr in the order they arrived; the end of it when `truncated`. */
    output: string;
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    truncated: boolean;
    /** Set when the program did not start. */
    error?: string;
}

/**
 * Run a program in its own process group. The deadline, an exit signal of this process and a command that ends while
 * a child of it still runs all end the whole group.
 */
export const runInGroup = ({
    command,
    args,
    cwd,
    timeoutMs,
    env,
}: {
    command: string;
    args: string[];
    cwd: string;
    timeoutMs: number;
    env?: Record<string, string>;
}): Promise<GroupRun> =>
    new Promise((resolve) => {
        const child = spawn(command, args, {
            cwd,
            detached: true,
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, ...env },
        });
        let output = "";
        let truncated = false;
        let timedOut = false;
        let grace: ReturnType<typeof setTimeout> | undefined;
        let settled = false;
        const collect = (chunk: string): void => {
            output += chunk;
            if (output.length > MAX_OUTPUT_CHARS) {
                output = output.slice(-MAX_OUTPUT_CHARS);
                truncated = true;
            }
        };
        const killGroup = (): void => {
            if (child.pid === undefined) {
                return;
            }

            try {
                // pid-verified: negative pid = the process group of the child spawned above
                process.kill(-child.pid, "SIGKILL");
            } catch {
                // The group has ended already.
            }
        };
        const onSignal = (signal: NodeJS.Signals): void => {
            killGroup();
            process.off(signal, onSignal);
            // pid-verified: this process
            process.kill(process.pid, signal);
        };
        for (const signal of SIGNALS) {
            process.on(signal, onSignal);
        }

        const deadline = setTimeout(
            () => {
                timedOut = true;
                killGroup();
            },
            Math.max(1, timeoutMs)
        );
        const finish = (end: { exitCode: number | null; signal: string | null; error?: string }): void => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(deadline);
            clearTimeout(grace);
            killGroup();
            child.stdout?.destroy();
            child.stderr?.destroy();
            for (const signal of SIGNALS) {
                process.off(signal, onSignal);
            }

            resolve({ output, timedOut, truncated, ...end });
        };

        child.stdout?.setEncoding("utf8").on("data", collect);
        child.stderr?.setEncoding("utf8").on("data", collect);
        child.on("error", (err) => finish({ exitCode: null, signal: null, error: err.message }));
        child.on("exit", (exitCode, signal) => {
            grace = setTimeout(() => finish({ exitCode, signal }), PIPE_GRACE_MS);
        });
        child.on("close", (exitCode, signal) => finish({ exitCode, signal }));
    });

/** `dir` and every folder above it, up to and including the git root (the file system root outside git). */
export const foldersUpward = (dir: string): string[] => {
    const folders = [dir];
    for (let at = dir; !fs.existsSync(path.join(at, ".git")) && path.dirname(at) !== at; ) {
        at = path.dirname(at);
        folders.push(at);
    }

    return folders;
};

/** The path with its links followed; a file that does not exist keeps its name under the real folder. */
export const realPath = (abs: string): string => {
    try {
        return fs.realpathSync(abs);
    } catch {
        const parent = path.dirname(abs);
        return parent === abs ? abs : path.join(realPath(parent), path.basename(abs));
    }
};

const onPath = (name: string): string | null => Bun.which(name, { PATH: process.env.PATH ?? "" });

const findCompiler = (dir: string): string | null => {
    const global = onPath("tsc-rs");
    if (global !== null) {
        return global;
    }

    for (const name of ["tsgo", "tsc"]) {
        for (let at = dir; ; at = path.dirname(at)) {
            const candidate = path.join(at, "node_modules", ".bin", name);
            if (fs.existsSync(candidate)) {
                return candidate;
            }

            if (path.dirname(at) === at) {
                break;
            }
        }
    }

    return null;
};

interface Diagnostics {
    problems: TypeProblem[];
    /** Errors that name no file. */
    global: string[];
    /** The files of --listFiles, with their links followed. */
    listed: Set<string>;
}

const readDiagnostics = (output: string, configDir: string): Diagnostics => {
    const problems: TypeProblem[] = [];
    const global: string[] = [];
    const listed = new Set<string>();
    let last: TypeProblem | undefined;
    for (const line of output.split(/\r?\n/)) {
        const found = DIAGNOSTIC_RE.exec(line);
        if (found) {
            last = { file: path.resolve(configDir, found[1]), line: Number(found[2]), code: found[3], text: found[4] };
            problems.push(last);
            continue;
        }

        const unplaced = GLOBAL_DIAGNOSTIC_RE.exec(line);
        if (unplaced) {
            global.push(`${unplaced[1]}: ${unplaced[2]}`);
            last = undefined;
            continue;
        }

        if (/^\s+\S/.test(line) && last !== undefined) {
            last.text += `\n${line.trim()}`;
            continue;
        }

        last = undefined;
        if (path.isAbsolute(line)) {
            listed.add(realPath(line));
        }
    }

    return { problems, global, listed };
};

interface TypeRecord {
    time: string;
    compiler: string;
    tsconfig: string;
    /** The file is relative to the folder of the tsconfig; the line is not kept, because lines move. */
    errors: { file: string; code: string; text: string }[];
}

const recordPath = (tsconfig: string): string =>
    path.join(journalHome(), "types", `${createHash("sha256").update(tsconfig).digest("hex")}.json`);

const isRecord = (value: unknown): value is TypeRecord =>
    typeof value === "object" &&
    value !== null &&
    "compiler" in value &&
    typeof value.compiler === "string" &&
    "errors" in value &&
    Array.isArray(value.errors);

/** null without a record; a text when there is one that cannot be read. */
const readRecord = (file: string): TypeRecord | string | null => {
    if (!fs.existsSync(file)) {
        return null;
    }

    try {
        const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
        return isRecord(value) ? value : "it has another shape";
    } catch (err) {
        return String(err);
    }
};

const writeRecord = (file: string, record: TypeRecord): string | null => {
    const draft = `${file}.${process.pid}.tmp`;
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(draft, JSON.stringify(record));
        fs.renameSync(draft, file);
        return null;
    } catch (err) {
        return String(err);
    }
};

const errorKey = ({ file, code, text }: { file: string; code: string; text: string }): string =>
    JSON.stringify([file, code, text]);

interface ConfigCheck {
    ran: string;
    added: TypeProblem[];
    known: number;
    first?: true;
    unknown?: string;
}

const checkConfig = async ({
    tsconfig,
    written,
    timeoutMs,
    cwd,
}: {
    tsconfig: string;
    written: string[];
    timeoutMs: number;
    cwd: string;
}): Promise<ConfigCheck> => {
    const configDir = path.dirname(tsconfig);
    const shown = displayPath(cwd, tsconfig);
    const none = (ran: string, unknown: string): ConfigCheck => ({ ran, added: [], known: 0, unknown });
    const compiler = findCompiler(configDir);
    if (compiler === null) {
        return none("", `no TypeScript compiler (tsc-rs, tsgo or tsc) for ${shown}`);
    }

    // --listFiles tells whether the tsconfig covers the written files: without it a file it leaves out reads as clean.
    const args = ["--noEmit", "--pretty", "false", "--listFiles", "-p", tsconfig];
    const ran = `${compiler} ${args.join(" ")}`;
    const run = await runInGroup({ command: compiler, args, cwd: configDir, timeoutMs });
    const tail = run.output.trim().split("\n").slice(-5).join("\n");
    if (run.timedOut) {
        return none(ran, `the type check of ${shown} timed out after ${Math.round(timeoutMs / 1000)} s`);
    }

    if (run.error !== undefined) {
        return none(ran, `the compiler did not start for ${shown}: ${run.error}`);
    }

    if (run.exitCode === null) {
        return none(ran, `the type check of ${shown} was killed by ${run.signal}`);
    }

    if (run.truncated) {
        return none(ran, `the output of the type check of ${shown} was too long to read`);
    }

    const { problems, global, listed } = readDiagnostics(run.output, configDir);
    // tsc exits with 0, 1 or 2 when it finished; every other code is a crash, whatever it printed first.
    if (run.exitCode > 2 || (run.exitCode !== 0 && problems.length === 0)) {
        const why = global.length > 0 ? global.join("; ") : tail;
        return none(ran, `the type check of ${shown} gave no verdict (exit ${run.exitCode}): ${why}`);
    }

    const left = written.filter((file) => fs.existsSync(file) && !listed.has(realPath(file)));
    if (left.length > 0) {
        const names = left.map((file) => displayPath(cwd, file)).join(", ");
        return none(ran, `${names}: not part of ${shown}, so the type check did not read it`);
    }

    const base = realPath(configDir);
    const current = [
        ...problems.map((problem) => ({ ...problem, abs: realPath(problem.file) })),
        ...global.map((text) => ({ abs: realPath(tsconfig), line: 0, code: text.split(":")[0], text, file: "" })),
    ];
    const keyed = current.map((problem) => ({ ...problem, file: path.relative(base, problem.abs) }));

    const file = recordPath(realPath(tsconfig));
    const earlier = readRecord(file);
    const counts = new Map<string, number>();
    if (earlier !== null && typeof earlier !== "string") {
        for (const error of earlier.errors) {
            counts.set(errorKey(error), (counts.get(errorKey(error)) ?? 0) + 1);
        }
    }

    const noBaseline = earlier === null || typeof earlier === "string";
    const added: TypeProblem[] = [];
    for (const problem of keyed) {
        const key = errorKey(problem);
        const remaining = counts.get(key) ?? 0;
        if (remaining > 0) {
            counts.set(key, remaining - 1);
            continue;
        }

        const { line, code, text } = problem;
        const shownFile = displayPath(realPath(cwd), problem.abs);
        added.push({ file: shownFile, line, code, text, ...(noBaseline ? { noBaseline: true as const } : {}) });
    }

    const notes: string[] = [];
    if (earlier === null) {
        notes.push("no earlier check to compare with");
    } else if (typeof earlier === "string") {
        notes.push(`the earlier record could not be read, so every error is listed: ${earlier}`);
    } else if (earlier.compiler !== compiler) {
        notes.push(`the earlier check used ${earlier.compiler}`);
    }

    const failed = writeRecord(file, {
        time: new Date().toISOString(),
        compiler,
        tsconfig,
        errors: keyed.map(({ file, code, text }) => ({ file, code, text })),
    });
    if (failed !== null) {
        notes.push(`this check could not be recorded: ${failed}`);
    }

    return {
        ran: notes.length === 0 ? ran : `${ran} (${notes.join("; ")})`,
        added,
        known: earlier !== null && typeof earlier !== "string" ? earlier.errors.length : 0,
        ...(noBaseline ? { first: true as const } : {}),
    };
};

export const checkTypes = async ({
    cwd,
    written,
    timeoutMs = DEFAULT_TIMEOUT_MS,
}: AfterWriteInput): Promise<TypeCheckResult> => {
    const configs = new Map<string, string[]>();
    const unknown: string[] = [];
    for (const file of written) {
        if (!TS_FILE_RE.test(file)) {
            continue;
        }

        const tsconfig = foldersUpward(path.dirname(file))
            .map((folder) => path.join(folder, "tsconfig.json"))
            .find((candidate) => fs.existsSync(candidate));
        if (tsconfig === undefined) {
            unknown.push(`no tsconfig.json above ${displayPath(cwd, file)}`);
            continue;
        }

        configs.set(tsconfig, [...(configs.get(tsconfig) ?? []), file]);
    }

    const result: TypeCheckResult = { ran: [], added: [], known: 0 };
    const deadline = Date.now() + timeoutMs;
    for (const [tsconfig, files] of configs) {
        const left = deadline - Date.now();
        if (left <= 0) {
            unknown.push(`the type check of ${displayPath(cwd, tsconfig)} timed out before it started`);
            continue;
        }

        const check = await checkConfig({ tsconfig, written: files, timeoutMs: left, cwd });
        if (check.ran !== "") {
            result.ran.push(check.ran);
        }

        result.added.push(...check.added);
        result.known += check.known;
        if (check.first) {
            result.first = true;
        }

        if (check.unknown !== undefined) {
            unknown.push(check.unknown);
        }
    }

    if (unknown.length > 0) {
        result.unknown = unknown.join("; ");
    }

    return result;
};
