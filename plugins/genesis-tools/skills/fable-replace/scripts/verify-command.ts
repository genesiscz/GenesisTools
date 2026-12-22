/**
 * fable-replace — RUNNING THE VERIFY COMMAND, the check a sweep runs after it wrote.
 *
 * The command is captured, never inherited. That lets the CLI trim what the reader sees
 * (a green test run is a five-line summary, not 300 lines), save the whole output beside
 * the backup, and tell three outcomes apart: exit 0 is a pass; a real non-zero exit is a
 * fail; no exit status at all (a signal, the timeout, more output than the buffer holds)
 * is "unknown", which means the sweep is on disk and the verdict could not be measured.
 * That is neither a pass nor a test failure, and it is never reported as one.
 *
 * A red verify never rolls the sweep back. The reasons live in sweep-many-files.ts.
 *
 * A verify control runs first when one is set: a known-bad probe goes into the edited folder, and a command that
 * does not report it proves nothing about that folder, so its green is never trusted ("missed" is status "unknown",
 * and the real verify does not run).
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { claimedControlRun } from "./internal";
import { stringifyJson } from "./json";
import type { RunVerifyParams, VerifyControl, VerifyResult } from "./types";

/** A fixed backstop, not a flag: one more flag is one more thing to get wrong. */
export const VERIFY_TIMEOUT_MS = 15 * 60 * 1000;
/** Well above any test runner's output. The 1 MB default turned a green suite into ENOBUFS. */
const VERIFY_MAX_BUFFER = 64 * 1024 * 1024;
const PASS_TAIL_LINES = 5;
const FAIL_HEAD_LINES = 40;
const FAIL_TAIL_LINES = 60;
/** One line can be a 50 KB JSON blob; the reader gets its start. */
const MAX_LINE_CHARS = 500;
export const VERIFY_OUTPUT_FILE = "verify-output.txt";
const CONTROL_TAIL_LINES = 20;
const CONTROL_MISSED_REASON = "the verify command did not report the probe";

/**
 * The TypeScript preset of the verify control: one TS2322 line under any tsconfig. The `export` makes the probe a
 * module, so it cannot clash with a global script, and tsc and tsc-rs both name the file in the error line.
 */
export const TS_VERIFY_CONTROL: VerifyControl = {
    probeName: "fable-replace-probe.ts",
    probeContent: 'export const fableReplaceProbe: number = "the fable-replace verify control";\n',
    expectInOutput: "fable-replace-probe.ts",
};

const clip = (line: string): string =>
    line.length <= MAX_LINE_CHARS ? line : `${line.slice(0, MAX_LINE_CHARS)}… (+${line.length - MAX_LINE_CHARS} chars)`;

/** How bun, node, vitest, jest, mocha, TAP and XCTest report one test that passed. */
const PASSED_TEST = /^\s*(?:\(pass\)\s|[\u2713\u2714\u221a]\s|ok \d+\b|PASS\s|Test Case .+ passed \()/;

/**
 * Head and tail around an omitted-lines marker; the whole output when it is short enough. Of a longer output the lines
 * of passed tests go first, so they never push a failure into the omitted middle.
 */
export const trimOutput = ({ lines, head, tail }: { lines: string[]; head: number; tail: number }): string[] => {
    if (lines.length <= head + tail) {
        return lines.map(clip);
    }

    const telling = lines.filter((line) => !PASSED_TEST.test(line));
    const passed = lines.length - telling.length;
    const note = passed === 0 ? [] : [`… ${passed} line(s) of passed tests left out …`];
    if (telling.length <= head + tail) {
        return [...note, ...telling.map(clip)];
    }

    const omitted = telling.length - head - tail;
    return [
        ...note,
        ...telling.slice(0, head).map(clip),
        `… ${omitted} line(s) omitted …`,
        ...telling.slice(-tail).map(clip),
    ];
};

const REFUSALS = {
    pipe: "contains a pipe.\nA pipeline reports the LAST command's exit code, so a failing test reads as PASS\n(/bin/sh), and `set -o pipefail` reports FAIL when `head` closes the pipe early.\nBoth lie. Drop the pipe: this CLI already trims the output for you.\nIf you truly need one, own the exit code yourself:\n  --verify \"bash -c 'set -o pipefail; <your pipeline>'\"",
    chain: "contains a `;` chain. Only the LAST command's exit code is reported, so `a; b` turns a red `a` into a green verify. Chain with `&&`, or run one command.",
    newline:
        "spans more than one line. Only the LAST line's exit code is reported, so an earlier red line reads as PASS. Chain with `&&`, or run one command.",
    background:
        "contains a background `&`. A backgrounded command returns 0 immediately, so the check never reaches a verdict. Run it in the foreground.",
};

/**
 * Refuse only the shell operators that can hide a non-zero exit status: a pipe, a `;`
 * chain, a newline, a background `&`. Redirects, `$( )`, backticks and `VAR=1` prefixes
 * cannot change the status of the command whose status is read, so they pass. `&&`
 * and `||` pass too. Anything inside single or double quotes is opaque, which is the
 * escape hatch: `bash -c 'set -o pipefail; …'` names the risk in the command itself.
 *
 * A quote-state scanner, not a shell parser: a pipe inside `$( )` is refused as well.
 * That false positive is cheaper than a parser. Measured on this machine: `exit 7 | cat`
 * is status 0 under /bin/sh, and `bash -o pipefail` turns `rg | head` into a false FAIL.
 */
export const checkVerifyCommand = (command: string): { refusal?: string; warning?: string } => {
    let single = false;
    let double = false;
    let unquoted = "";
    let found: keyof typeof REFUSALS | undefined;
    for (let i = 0; i < command.length && found === undefined; i += 1) {
        const ch = command[i];
        const next = command[i + 1];
        if (single) {
            if (ch === "'") {
                single = false;
            }

            continue;
        }

        if (ch === "\\") {
            i += 1;
            continue;
        }

        if (double) {
            if (ch === '"') {
                double = false;
            }

            continue;
        }

        if (ch === "'") {
            single = true;
            continue;
        }

        if (ch === '"') {
            double = true;
            continue;
        }

        unquoted += ch;
        if (ch === "|") {
            if (next === "|") {
                unquoted += next;
                i += 1;
                continue;
            }

            found = "pipe";
        } else if (ch === ";") {
            found = "chain";
        } else if (ch === "\n") {
            found = "newline";
        } else if (ch === "&") {
            if (next === "&" || next === ">") {
                unquoted += next;
                i += 1;
                continue;
            }

            const prev = command[i - 1];
            if (prev === ">" || prev === "<") {
                continue;
            }

            found = "background";
        }
    }

    if (found !== undefined) {
        return { refusal: `--verify ${stringifyJson(command)} ${REFUSALS[found]}\nNothing was written.` };
    }

    if (unquoted.includes("/dev/null")) {
        return {
            warning: `--verify ${stringifyJson(command)} sends output to /dev/null: the check still runs, but the lines needed to fix forward are discarded. Drop the redirect; the CLI trims the output itself.`,
        };
    }

    return {};
};

/** Why a verify has no exit status, in the reader's words. */
export const verifyUnknownReason = (
    verify: Pick<VerifyResult, "timedOut" | "buffered" | "signal" | "ms" | "error">
): string => {
    if (verify.timedOut) {
        return `timed out after ${Math.round(verify.ms / 1000)} s`;
    }

    if (verify.buffered) {
        return "its output exceeded the 64 MB capture buffer";
    }

    if (verify.signal !== null) {
        return `killed by ${verify.signal}`;
    }

    return verify.error ?? "no exit status";
};

/** The code of a Node error (`EEXIST`, `ETIMEDOUT`), when it has one. */
const errnoCode = (err: unknown): string | undefined =>
    typeof err === "object" && err !== null && "code" in err && typeof err.code === "string" ? err.code : undefined;

/** One captured run of a command: what the real verify and its control both measure. */
interface CapturedRun extends Pick<VerifyResult, "timedOut" | "buffered" | "signal" | "ms" | "error"> {
    output: string;
    exitCode: number | null;
}

/**
 * Run a command through the shell with both streams captured and stdin closed (the CLI already consumed its own
 * stdin for the spec, and an interactive prompt inside a check would hang the sweep).
 */
const captureRun = ({ command, cwd, timeoutMs }: { command: string; cwd: string; timeoutMs: number }): CapturedRun => {
    const started = Date.now();
    const child = spawnSync(command, {
        shell: true,
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        maxBuffer: VERIFY_MAX_BUFFER,
        timeout: timeoutMs,
    });
    const ms = Date.now() - started;
    const errorCode = errnoCode(child.error);
    return {
        // Separate pipes cannot interleave the two streams. stdout first, then stderr, which
        // keeps a test runner's summary (stderr for `bun test`) at the tail where a reader looks.
        output: `${child.stdout ?? ""}${child.stderr ?? ""}`,
        exitCode: child.status,
        signal: child.signal ?? null,
        timedOut: errorCode === "ETIMEDOUT",
        buffered: errorCode === "ENOBUFS",
        ms,
        error: child.error === undefined ? undefined : String(child.error.message ?? child.error),
    };
};

const outputLines = (output: string): string[] => (output.length === 0 ? [] : output.replace(/\n$/, "").split("\n"));

/** The verify itself, with no control: the verdict, the lines to show, and the whole output saved when it can be. */
const runRealVerify = ({
    command,
    cwd,
    backupDir,
    timeoutMs,
}: {
    command: string;
    cwd: string;
    backupDir?: string;
    timeoutMs: number;
}): VerifyResult => {
    const run = captureRun({ command, cwd, timeoutMs });
    const { output } = run;
    const status: VerifyResult["status"] = run.exitCode === 0 ? "pass" : run.exitCode === null ? "unknown" : "fail";

    let outputFile: string | undefined;
    if (backupDir !== undefined) {
        try {
            fs.mkdirSync(backupDir, { recursive: true });
            outputFile = path.join(backupDir, VERIFY_OUTPUT_FILE);
            fs.writeFileSync(outputFile, output);
        } catch (err) {
            console.error(`could not save the verify output: ${String(err)}`);
            outputFile = undefined;
        }
    }

    const lines = outputLines(output);
    let shown: string[];
    if (status === "pass") {
        shown = lines.slice(-PASS_TAIL_LINES).map(clip);
        if (lines.length > PASS_TAIL_LINES) {
            const where = outputFile === undefined ? "" : ` (full output: ${outputFile})`;
            shown.unshift(`… ${lines.length - PASS_TAIL_LINES} earlier line(s) suppressed${where}`);
        }
    } else {
        shown = trimOutput({ lines, head: FAIL_HEAD_LINES, tail: FAIL_TAIL_LINES });
    }

    return {
        command,
        status,
        exitCode: run.exitCode,
        signal: run.signal,
        timedOut: run.timedOut,
        buffered: run.buffered,
        ms: run.ms,
        outputChars: output.length,
        shown,
        outputFile,
        error: run.error,
    };
};

export interface RunVerifyControlParams {
    command: string;
    cwd: string;
    /** Absolute folder the probe is written into. */
    probeDir: string;
    control: VerifyControl;
    /** Default 15 minutes. */
    timeoutMs?: number;
}

/** What one control run found. `reason` says why the state is not "caught". */
export interface VerifyControlRun {
    state: "caught" | "missed" | "unknown";
    exitCode: number | null;
    /** The last lines the command printed while the probe was there. */
    outputTail: string[];
    reason?: string;
}

/** Why the probe is still on disk, or null when it is gone. */
const removeProbe = (probePath: string): string | null => {
    try {
        fs.unlinkSync(probePath);
    } catch (err) {
        // ENOENT: the command removed the probe itself, so nothing is left behind.
        if (errnoCode(err) !== "ENOENT") {
            const reason = `could not remove the verify control probe ${probePath}: ${String(err)}`;
            console.error(reason);

            return reason;
        }
    }

    return null;
};

/**
 * Prove that the verify command covers `probeDir` before its green is trusted: write a known-bad probe there, run
 * the command once. "caught" needs a non-zero exit AND `expectInOutput` in what it printed. The probe never
 * replaces an existing file, and a finally block removes it, so a timeout or a throw leaves nothing behind. A run with no exit status is
 * "unknown", because a control that cannot finish says nothing about the folder.
 */
export const runVerifyControl = (params: RunVerifyControlParams): VerifyControlRun => {
    const { command, cwd, probeDir, control, timeoutMs = VERIFY_TIMEOUT_MS } = params;
    const refuse = (reason: string): VerifyControlRun => ({ state: "unknown", exitCode: null, outputTail: [], reason });
    const { owner, receipt } = claimedControlRun();
    const owned = owner !== undefined && /^[A-Za-z0-9-]+$/.test(owner);
    const probeName = owned ? control.probeName.replace(/(\.[^.]+)?$/, `-${owner}$1`) : control.probeName;
    const expectInOutput = owned && control.expectInOutput === control.probeName ? probeName : control.expectInOutput;
    if (probeName === "" || probeName === "." || probeName === ".." || path.basename(probeName) !== probeName) {
        return refuse(`the verify control probe name ${stringifyJson(probeName)} is not a plain file name`);
    }

    if (expectInOutput === "") {
        return refuse("the verify control has an empty expectInOutput, which every output contains");
    }

    const probePath = path.join(path.resolve(cwd, probeDir), probeName);
    if (owned && receipt) {
        try {
            // The adapter names a path in a folder it just made. "wx": whatever is there already is not this run's file.
            fs.writeFileSync(receipt, stringifyJson({ probePath, probeContent: control.probeContent }), {
                flag: "wx",
                mode: 0o600,
            });
        } catch (err) {
            return refuse(
                `could not write the verify control receipt ${receipt}, so no probe was made: ${String(err)}`
            );
        }
    }

    try {
        // "wx" fails on an existing file, so a file the user owns is never written over or removed.
        const fd = fs.openSync(probePath, "wx");
        try {
            fs.writeFileSync(fd, control.probeContent);
        } catch (err) {
            // This run created the file, so a write that fails (a full disk) must not leave it in the edited folder.
            removeProbe(probePath);
            throw err;
        } finally {
            fs.closeSync(fd);
        }
    } catch (err) {
        return refuse(
            errnoCode(err) === "EEXIST"
                ? `the verify control probe ${probePath} already exists, so it was left untouched; move it away first`
                : `could not write the verify control probe ${probePath}: ${String(err)}`
        );
    }

    let run: CapturedRun;
    let leftBehind: string | null = null;
    try {
        run = captureRun({ command, cwd, timeoutMs });
    } finally {
        leftBehind = removeProbe(probePath);
    }

    const outputTail = outputLines(run.output).slice(-CONTROL_TAIL_LINES).map(clip);

    if (leftBehind !== null) {
        return {
            state: "unknown",
            exitCode: run.exitCode,
            outputTail,
            reason: `${leftBehind}; the real verify was skipped because the tree still holds the known-bad probe`,
        };
    }

    if (run.exitCode === null) {
        const reason = `the verify control run has no exit status (${verifyUnknownReason(run)})`;
        return { state: "unknown", exitCode: null, outputTail, reason };
    }

    // The verify passes on exit 0, so a command that ends 0 with the broken file there cannot fail on a bad file,
    // whatever it printed about it.
    if (run.exitCode === 0) {
        const reason = `${CONTROL_MISSED_REASON} ${probePath} as a failure: it ended with exit 0 although a broken file was there, so its green proves nothing. A pipe or "|| true" that hides the exit code is the usual cause`;
        return { state: "missed", exitCode: run.exitCode, outputTail, reason };
    }

    if (!run.output.includes(expectInOutput)) {
        const reason = `${CONTROL_MISSED_REASON} ${probePath}: its output (exit ${run.exitCode}) does not contain ${stringifyJson(expectInOutput)}, so a green from it would not cover that folder`;
        return { state: "missed", exitCode: run.exitCode, outputTail, reason };
    }

    return { state: "caught", exitCode: run.exitCode, outputTail };
};

/**
 * Run the verify command and return the verdict plus the lines to show. With a control, the probe runs first and
 * the real verify runs only when the control caught it; any other control state is status "unknown" with the
 * reason in `error`. It prints nothing itself, so the caller owns the order of the narration.
 */
export const runVerifyCommand = ({
    command,
    cwd,
    backupDir,
    timeoutMs = VERIFY_TIMEOUT_MS,
    control,
    probeDir,
}: RunVerifyParams): VerifyResult => {
    if (control === undefined) {
        return runRealVerify({ command, cwd, backupDir, timeoutMs });
    }

    const started = Date.now();
    const checked = runVerifyControl({ command, cwd, probeDir: probeDir ?? ".", control, timeoutMs });
    if (checked.state === "caught") {
        // The two runs share one limit, so a caller that waits for it gets its answer.
        const left = Math.max(1, timeoutMs - (Date.now() - started));
        return { ...runRealVerify({ command, cwd, backupDir, timeoutMs: left }), control: "caught" };
    }

    // The real verify did not run, so it has no exit status, signal, timeout or output of its own.
    const result: VerifyResult = {
        command,
        status: "unknown",
        exitCode: null,
        signal: null,
        timedOut: false,
        buffered: false,
        ms: Date.now() - started,
        outputChars: 0,
        shown: checked.outputTail,
        error: checked.reason,
    };
    if (checked.state === "missed") {
        result.control = "missed";
    }

    return result;
};
