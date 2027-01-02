import { existsSync, mkdtempSync, readFileSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { currentCaller } from "@genesiscz/utils/agent/runtime";
import { harnessDrivers, harnessOfRuntimeAgent } from "@genesiscz/utils/ai/providers/harness-index";
import { PLAIN_OUTPUT_ENV } from "@genesiscz/utils/cli/executor";
import { env } from "@genesiscz/utils/env";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { isJsonObject, SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { ToolAnswer } from "@genesiscz/utils/mcp/tool-entry";
import { endDetachedGroup, killProcessGroup } from "@genesiscz/utils/process/killWithEscalation";
import { shellCommandLine } from "@genesiscz/utils/shell/quote";

const log = logger.child({ component: "genesis-tools-mcp:replace" });

/**
 * The fable-replace CLI of this checkout. The server never imports the engine: one gateway serves every session, the
 * engine prints to stdout, reads `process.argv` and `process.env`, and its verify blocks in a `spawnSync`.
 */
export const FABLE_REPLACE_CLI_PATH = join(
    moduleDir(import.meta),
    "..",
    "..",
    "..",
    "..",
    "plugins",
    "genesis-tools",
    "skills",
    "fable-replace",
    "scripts",
    "cli.ts"
);

/** One minute over the engine's own 15-minute verify backstop, so the engine reports its timeout first. */
const CHILD_DEADLINE_MS = 16 * 60_000;
/**
 * When a run with a check, a verify, a temporary run or a proof answers, whatever its commands still do. A client that stops waiting loses the undo id
 * of a write that landed (2026-12-22: a type check on a loaded Mac outlived a 120 s call limit), so this stays below
 * that limit with room for the start of the CLI and its answer.
 */
const TIME_LIMIT_MS = 90_000;
/** How long the CLI's process group has after SIGTERM before it gets SIGKILL. */
const KILL_GRACE_MS = 5_000;
const STDERR_TAIL_LINES = 60;
const STDOUT_TAIL_LINES = 10;
const CHILD_NAME = "fable-replace CLI";

const DIFF_LEVELS = ["none", "stat", "full"] as const;
const VERIFY_CONTROLS = ["ts"] as const;
const REGEX_FLAGS = /^[dgimsuvy]*$/;
const CHECK_LEVELS = ["none", "fast", "full"] as const;
const REPORT_SIZES = ["short", "full"] as const;
const ENDINGS = ["pass", "fail"] as const;
const REPLACE_DOORS = [
    "edits",
    "spec",
    "renameModule",
    "editsFile",
    "specFile",
    "renameModuleFile",
    "retry",
    "conflicts",
    "resolve",
    "prove",
    "undo",
] as const;
/** Each file door and the CLI flag that reads its file. */
const FILE_DOORS = { editsFile: "--edits", specFile: "--spec", renameModuleFile: "--rename-module" } as const;
/** A saved retry input's CLI door: the file door that takes it back, and the input field it replaces. */
const RETRY_DOORS: Record<string, { fileKey: keyof typeof FILE_DOORS; field: string }> = {
    edits: { fileKey: "editsFile", field: "edits" },
    spec: { fileKey: "specFile", field: "spec" },
    "rename-module": { fileKey: "renameModuleFile", field: "renameModule" },
};
const REPLACE_OPTIONS = [
    "cwd",
    "dryRun",
    "diff",
    "check",
    "report",
    "verify",
    "verifyControl",
    "temporarily",
    "sessionId",
    "fix",
];
const REPLACE_KEYS: string[] = [...REPLACE_DOORS, ...REPLACE_OPTIONS];
const FIND_KEYS = ["cwd", "pattern", "regex", "flags", "roots", "exts", "file", "symbol", "heading", "part", "at"];

/** One run of the CLI: its whole argv, where it runs, and the text on its stdin (none: an empty stdin). */
export interface ReplaceChildRequest {
    argv: string[];
    cwd: string;
    env: Record<string, string | undefined>;
    stdin?: string;
    timeoutMs: number;
    signal?: AbortSignal;
}

export interface ReplaceChildResult {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    /** Set when this side ended the child: its deadline passed, or the MCP call was cancelled. */
    stoppedBy?: "deadline" | "cancelled" | "output-limit";
}

export type ReplaceSpawner = (request: ReplaceChildRequest) => Promise<ReplaceChildResult>;

/** What a call runs with: the call's abort signal, and the spawner (a test passes a fake one). */
export interface GenesisReplaceDeps {
    signal?: AbortSignal;
    spawn?: ReplaceSpawner;
}

/**
 * Runs the CLI as the leader of its own process group, so a cancel or the deadline also ends the verify command the
 * engine started. SIGTERM first; the whole group gets SIGKILL when it still holds the pipes after the grace time.
 */
export async function spawnCli(request: ReplaceChildRequest): Promise<ReplaceChildResult> {
    request.signal?.throwIfAborted();
    const receiptDir = mkdtempSync(join(tmpdir(), "fable-replace-control-"));
    const receipt = join(receiptDir, "probe.json");
    const owner = basename(receiptDir);
    let child: Bun.Subprocess<"ignore" | Blob, "pipe", "pipe">;
    try {
        child = Bun.spawn({
            cmd: request.argv,
            cwd: request.cwd,
            env: { ...request.env, FABLE_REPLACE_CONTROL_RECEIPT: receipt, FABLE_REPLACE_CONTROL_OWNER: owner },
            stdin: request.stdin === undefined ? "ignore" : new Blob([request.stdin]),
            stdout: "pipe",
            stderr: "pipe",
            detached: true,
        });
    } catch (error) {
        rmdirSync(receiptDir);
        throw error;
    }
    let stoppedBy: ReplaceChildResult["stoppedBy"];
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const stop = (reason: "deadline" | "cancelled" | "output-limit"): void => {
        stoppedBy ??= reason;
        killProcessGroup(child, "SIGTERM", CHILD_NAME);
        // Runs only while the reads below still hold the child's pipes, so the group id is still this child's.
        escalation ??= setTimeout(() => endDetachedGroup(child, { outputOpen: true, what: CHILD_NAME }), KILL_GRACE_MS);
    };
    const onAbort = (): void => stop("cancelled");
    request.signal?.addEventListener("abort", onAbort, { once: true });
    const deadline = setTimeout(() => stop("deadline"), request.timeoutMs);

    // stdout stops the child when it overflows; stderr keeps its END, where the last diagnostics (the verify error) are.
    const capture = async (stream: ReadableStream<Uint8Array>, maxBytes: number, stopOnOverflow: boolean) => {
        const reader = stream.getReader();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        let cut = false;
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            if (stopOnOverflow && bytes + value.byteLength > maxBytes) {
                stop("output-limit");
                continue;
            }
            chunks.push(value);
            bytes += value.byteLength;
            while (bytes > maxBytes) {
                cut = true;
                const oldest = chunks[0];
                if (bytes - oldest.byteLength >= maxBytes || chunks.length > 1) {
                    chunks.shift();
                    bytes -= oldest.byteLength;
                } else {
                    chunks[0] = oldest.subarray(bytes - maxBytes);
                    bytes = maxBytes;
                }
            }
        }
        const text = Buffer.concat(chunks).toString("utf8");
        return cut ? `[earlier stderr was cut; this is its end]\n${text}` : text;
    };
    try {
        const [stdout, stderr] = await Promise.all([
            capture(child.stdout, 8 * 1024 * 1024, true),
            capture(child.stderr, 256 * 1024, false),
            child.exited,
        ]);
        return { exitCode: child.exitCode, stdout, stderr, ...(stoppedBy ? { stoppedBy } : {}) };
    } finally {
        clearTimeout(deadline);
        clearTimeout(escalation);
        request.signal?.removeEventListener("abort", onAbort);
        try {
            if (existsSync(receipt)) {
                const saved: unknown = SafeJSON.parse(readFileSync(receipt, "utf8"), { strict: true });
                if (
                    isJsonObject(saved) &&
                    typeof saved.probePath === "string" &&
                    typeof saved.probeContent === "string" &&
                    basename(saved.probePath).includes(owner) &&
                    existsSync(saved.probePath) &&
                    readFileSync(saved.probePath, "utf8") === saved.probeContent
                ) {
                    unlinkSync(saved.probePath);
                }
                unlinkSync(receipt);
            }
            rmdirSync(receiptDir);
        } catch (error) {
            log.warn({ error, receipt }, "could not clean the owned verify-control probe");
        }
    }
}

/**
 * The child's environment. The session it files its backups under is the calling session of this request (the
 * gateway's caller scope), so no caller writes into or prunes another session's undo trail; the `sessionId` input
 * counts only when the caller is not known. The harness comes from the caller's runtime agent. Inside a caller
 * scope this process's own harness session variables describe nobody (the gateway), so they are dropped: an inherited
 * one would otherwise name another session. A stdio server has no caller scope, and its variables are its host's.
 */
function childEnv(sessionId: string | undefined): Record<string, string> {
    const caller = currentCaller();
    const variables: Record<string, string | undefined> = { ...env.getProcessEnv(), ...PLAIN_OUTPUT_ENV };
    if (caller) {
        delete variables.FABLE_REPLACE_SESSION;
        delete variables.FABLE_REPLACE_HARNESS;
        for (const driver of harnessDrivers()) {
            const { sessionEnvKey, rootSessionEnvKey } = driver.parts.host;
            delete variables[sessionEnvKey];
            if (rootSessionEnvKey) {
                delete variables[rootSessionEnvKey];
            }
        }
    }

    const session = caller?.sessionId ?? sessionId;
    const harness = caller ? harnessOfRuntimeAgent(caller.agent) : null;
    if (session) {
        variables.FABLE_REPLACE_SESSION = session;
    }

    if (harness) {
        variables.FABLE_REPLACE_HARNESS = harness;
    }

    const defined: Record<string, string> = {};
    for (const [key, value] of Object.entries(variables)) {
        if (value !== undefined) {
            defined[key] = value;
        }
    }

    return defined;
}

async function runCli(input: {
    tool: string;
    flags: string[];
    cwd: string;
    stdin?: string;
    sessionId?: string;
    deps: GenesisReplaceDeps;
}): Promise<ReplaceChildResult> {
    const argv = [process.execPath, FABLE_REPLACE_CLI_PATH, ...input.flags];
    const spawn = input.deps.spawn ?? spawnCli;
    let result: ReplaceChildResult;
    try {
        result = await spawn({
            argv,
            cwd: input.cwd,
            env: childEnv(input.sessionId),
            stdin: input.stdin,
            timeoutMs: CHILD_DEADLINE_MS,
            signal: input.deps.signal,
        });
    } catch (error) {
        log.warn({ errorName: error instanceof Error ? error.name : typeof error }, "could not run fable-replace CLI");
        return { exitCode: null, stdout: "", stderr: "The CLI invocation failed. Its filesystem outcome is unknown." };
    }
    log.debug(
        {
            tool: input.tool,
            optionCount: input.flags.filter((arg) => arg.startsWith("--")).length,
            argumentChars: input.flags.reduce((sum, arg) => sum + arg.length, 0),
            cwd: input.cwd,
            stdinChars: input.stdin?.length ?? 0,
            exitCode: result.exitCode,
            stoppedBy: result.stoppedBy,
        },
        "fable-replace CLI ran"
    );
    return result;
}

function refuseUnknownKeys(tool: string, args: Record<string, unknown>, known: readonly string[]): void {
    const unknown = Object.keys(args).filter((key) => !known.includes(key));
    if (unknown.length > 0) {
        throw new Error(
            `${tool}: unknown argument ${unknown.map((key) => `"${key}"`).join(", ")}; known: ${known.join(", ")}. Nothing was run.`
        );
    }
}

function requireCwd(tool: string, args: Record<string, unknown>): string {
    const cwd = args.cwd;
    if (typeof cwd !== "string" || cwd.length === 0) {
        throw new Error(`${tool}: cwd is required, the absolute path of the folder the edit paths start from.`);
    }

    if (!isAbsolute(cwd)) {
        throw new Error(`${tool}: cwd must be an absolute path, got "${cwd}". Nothing was run.`);
    }

    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
        throw new Error(`${tool}: cwd "${cwd}" does not exist on this machine. Nothing was run.`);
    }

    return cwd;
}

function optionalString(tool: string, args: Record<string, unknown>, key: string): string | undefined {
    const value = args[key];
    if (value === undefined) {
        return undefined;
    }

    if (typeof value !== "string" || value.length === 0) {
        throw new Error(`${tool}: ${key} must be a non-empty string. Nothing was run.`);
    }

    return value;
}

function optionalBoolean(tool: string, args: Record<string, unknown>, key: string): boolean | undefined {
    const value = args[key];
    if (value !== undefined && typeof value !== "boolean") {
        throw new Error(`${tool}: ${key} must be true or false. Nothing was run.`);
    }

    return value;
}

function optionalChoice<T extends string>(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    choices: readonly T[]
): T | undefined {
    const value = args[key];
    if (value === undefined) {
        return undefined;
    }

    const choice = choices.find((candidate) => candidate === value);
    if (choice === undefined) {
        throw new Error(`${tool}: ${key} must be one of ${choices.join(", ")}. Nothing was run.`);
    }

    return choice;
}

/** String lists are passed as JSON, so every filename stays one item. */
function optionalList(tool: string, args: Record<string, unknown>, key: string): string[] | undefined {
    const value = args[key];
    if (value === undefined) {
        return undefined;
    }

    if (!Array.isArray(value) || value.length === 0) {
        throw new Error(`${tool}: ${key} must be a non-empty array of strings. Nothing was run.`);
    }

    return value.map((item) => {
        if (typeof item !== "string" || item.length === 0) {
            throw new Error(`${tool}: every ${key} item must be a non-empty string. Nothing was run.`);
        }

        return item;
    });
}

/**
 * A call with a `file` or a `move` of its own is one edit written flat: every key that is no option belongs to that edit. The
 * engine knows the edit keys and names the one that is meant, so this side keeps no second list of them.
 */
function withFlatEdit(args: Record<string, unknown>): Record<string, unknown> {
    if (args.file === undefined && args.move === undefined) {
        return args;
    }

    const own = Object.entries(args).filter(([key]) => !REPLACE_KEYS.includes(key));
    const options = Object.fromEntries(Object.entries(args).filter(([key]) => REPLACE_KEYS.includes(key)));
    if (options.edits !== undefined) {
        throw new Error(
            `genesis_replace: ${own.map(([key]) => key).join(", ")} stand beside edits; put that edit into the edits array. Nothing was run.`
        );
    }

    return { ...options, edits: Object.fromEntries(own) };
}

/** The door flag and the stdin payload of the one door the call names. */
function replaceDoor(args: Record<string, unknown>): { flags: string[]; stdin?: string } {
    if (args.fix !== undefined && args.retry === undefined) {
        throw new Error(
            "genesis_replace: fix changes a refused batch, so it needs retry, the file its answer named. Nothing was run."
        );
    }

    // Edits beside the answers to conflicts change lines outside the blocks: one run of the resolve door.
    const given = REPLACE_DOORS.filter(
        (door) => args[door] !== undefined && !(door === "edits" && args.resolve !== undefined)
    );
    if (given.length !== 1) {
        const got = given.length > 0 ? ` (got ${given.join(" and ")})` : "";
        throw new Error(
            `genesis_replace: pass one edit (file with find and replace, insertAfter, insertBefore or append) or exactly one of ${REPLACE_DOORS.join(", ")}${got}. Nothing was run.`
        );
    }

    // A file door: the input lives in a file, such as the retry.file a failed run saved, so a retry sends a path.
    const fileDoor = (Object.keys(FILE_DOORS) as (keyof typeof FILE_DOORS)[]).find((door) => args[door] !== undefined);
    if (fileDoor !== undefined) {
        const file = args[fileDoor];
        if (typeof file !== "string" || !isAbsolute(file)) {
            throw new Error(
                `genesis_replace: ${fileDoor} must be an absolute path to the input file. Nothing was run.`
            );
        }

        return { flags: [FILE_DOORS[fileDoor], file] };
    }

    if (args.retry !== undefined) {
        if (typeof args.retry !== "string" || !isAbsolute(args.retry)) {
            throw new Error("genesis_replace: retry must be the absolute path a refusal named. Nothing was run.");
        }

        if (args.fix === undefined) {
            return { flags: ["--edits", args.retry] };
        }

        return { flags: ["--edits", args.retry, "--fix", "-"], stdin: SafeJSON.stringify(args.fix) };
    }

    if (args.resolve !== undefined) {
        if (!isJsonObject(args.resolve)) {
            throw new Error("genesis_replace: resolve must be an object. Nothing was run.");
        }

        return { flags: ["--resolve", "-"], stdin: SafeJSON.stringify({ resolve: args.resolve, edits: args.edits }) };
    }

    if (args.edits !== undefined) {
        if (!isJsonObject(args.edits) && (!Array.isArray(args.edits) || args.edits.length === 0)) {
            throw new Error("genesis_replace: edits must be a non-empty array of edit objects. Nothing was run.");
        }

        return { flags: ["--edits", "-"], stdin: SafeJSON.stringify(args.edits) };
    }

    if (args.renameModule !== undefined) {
        if (!isJsonObject(args.renameModule)) {
            throw new Error(
                "genesis_replace: renameModule must be an object { file, symbol, to, roots }. Nothing was run."
            );
        }

        return { flags: ["--rename-module", "-"], stdin: SafeJSON.stringify(args.renameModule) };
    }

    if (args.conflicts !== undefined) {
        if (args.conflicts === true) {
            return { flags: ["--conflicts"] };
        }

        const ids = Array.isArray(args.conflicts) ? args.conflicts : [];
        if (ids.length === 0 || !ids.every((id) => typeof id === "string" && /^c\d+-[0-9a-f]+$/.test(id))) {
            throw new Error(
                "genesis_replace: conflicts takes true, or an array of conflict ids to see uncut. Nothing was run."
            );
        }

        return { flags: ["--conflicts", "--only", ids.join(",")] };
    }

    if (args.prove !== undefined) {
        if (!isJsonObject(args.prove)) {
            throw new Error("genesis_replace: prove must be an object. Nothing was run.");
        }

        return { flags: ["--prove", "-"], stdin: SafeJSON.stringify(args.prove) };
    }

    if (args.undo !== undefined) {
        if (typeof args.undo !== "string" || args.undo.length === 0 || args.undo.startsWith("-")) {
            throw new Error("genesis_replace: undo must be the undo id of an earlier answer. Nothing was run.");
        }

        return { flags: ["--undo", args.undo] };
    }

    if (typeof args.spec !== "string" || args.spec.trim().length === 0) {
        throw new Error("genesis_replace: spec must be the FRSPEC text of the run. Nothing was run.");
    }

    return { flags: [], stdin: args.spec };
}

/** The last `max` lines of a child's output, with one marker line that counts the lines cut before them. */
function tail(text: string, max: number, what: string): string[] {
    const trimmed = text.trimEnd();
    if (trimmed.length === 0) {
        return [];
    }

    const lines = trimmed.split("\n");
    if (lines.length <= max) {
        return lines;
    }

    const kept = lines.slice(-(max - 1));
    return [`… ${lines.length - kept.length} earlier ${what} line(s) cut`, ...kept];
}

/**
 * The child's JSON object (`v: 1`), or undefined when its stdout holds none. Under --json the CLI prints that object
 * and nothing else; its last line is tried too, so a stray line printed before it cannot hide the report.
 */
function childReport(stdout: string): Record<string, unknown> | undefined {
    const text = stdout.trim();
    if (text.length === 0) {
        return undefined;
    }

    for (const candidate of new Set([text, text.slice(text.lastIndexOf("\n") + 1)])) {
        try {
            const value: unknown = SafeJSON.parse(candidate, { strict: true });
            if (isJsonObject(value) && value.v === 1) {
                return value;
            }
        } catch (error) {
            log.debug({ error }, "the fable-replace CLI's stdout is not one JSON object");
        }
    }

    return undefined;
}

function howItEnded(result: ReplaceChildResult): string {
    if (result.stoppedBy === "output-limit") {
        return "was stopped because its report exceeded 8 MiB";
    }
    if (result.stoppedBy === "deadline") {
        return `was stopped after ${CHILD_DEADLINE_MS / 60_000} minutes`;
    }

    if (result.stoppedBy === "cancelled") {
        return "was stopped because the call was cancelled";
    }

    return result.exitCode === null ? "was ended by a signal" : `exited ${result.exitCode}`;
}

/** A child that gave no report: its exit, the end of its stdout and its stderr tail, as a failure report. */
function childFailure(tool: string, result: ReplaceChildResult): ToolAnswer {
    log.warn({ tool, exitCode: result.exitCode, stoppedBy: result.stoppedBy }, "the fable-replace CLI gave no report");
    const error = `the fable-replace CLI ${howItEnded(result)} without a JSON report on stdout`;
    const stdout = tail(result.stdout, STDOUT_TAIL_LINES, "stdout");
    const stderr = tail(result.stderr, STDERR_TAIL_LINES, "stderr");
    const lines = [`${tool}: ${error}.`];
    if (stdout.length > 0) {
        lines.push("", "stdout (end):", ...stdout);
    }

    if (stderr.length > 0) {
        lines.push("", "stderr (end):", ...stderr);
    }

    const stopped = result.stoppedBy ? { stoppedBy: result.stoppedBy } : {};
    return failure({ v: 1, ok: false, exitCode: result.exitCode, ...stopped, error }, lines.join("\n"));
}

function count(value: unknown): number | undefined {
    return Array.isArray(value) ? value.length : undefined;
}

/** One line a reader takes in at a glance; the report itself is the structured content. */
function runSummary(report: Record<string, unknown>): string {
    const parts = [`genesis_replace: ${report.ok === true ? "ok" : "FAILED"}`];
    if (typeof report.exitCode === "number") {
        parts.push(`exit ${report.exitCode}`);
    }

    if (report.dryRun === true) {
        parts.push("dry run");
    }

    const files = count(report.files);
    if (files !== undefined) {
        parts.push(`${files} file(s)`);
    }

    const written = count(report.written);
    if (written !== undefined && report.dryRun !== true) {
        parts.push(`${written} written`);
    }

    if (typeof report.missCount === "number") {
        parts.push(`${report.missCount} MISS`);
    }

    if (isJsonObject(report.verify) && typeof report.verify.status === "string") {
        const control = typeof report.verify.control === "string" ? ` (control ${report.verify.control})` : "";
        parts.push(`verify ${report.verify.status}${control}`);
    }

    if (typeof report.error === "string") {
        parts.push(`error: ${report.error}`);
    }

    return parts.join(", ");
}

/**
 * A failed call: isError, and ONE text block that is the JSON report plus a `summary` sentence, the same object as the
 * structured content. A code-mode REPL throws on isError and puts a JSON body, parsed, into the error's `detail`, so
 * the caller reads exitCode, written and backupDir as data instead of parsing a sentence.
 */
function failure(report: Record<string, unknown>, summary: string): ToolAnswer {
    const body = { ...report, summary };
    return { text: SafeJSON.stringify(body, { strict: true }), structuredContent: body, isError: true };
}

/** A call refused before the CLI ran (an unknown key, a bad value): exit 2, the shape of the CLI's own refusals. */
function usageFailure(error: unknown): ToolAnswer {
    const message = error instanceof Error ? error.message : String(error);
    return failure({ v: 1, ok: false, exitCode: 2, error: message }, message);
}

function objects(value: unknown): Record<string, unknown>[] {
    return Array.isArray(value) ? value.filter(isJsonObject) : [];
}

/** What a person reads of a failed run: the summary line, each MISS with its reason, and after exit 3 the undo. */
function failureSummary(report: Record<string, unknown>, stderr: string[], inlineInput: boolean): string {
    const lines = [runSummary(report)];
    for (const entry of objects(report.files)) {
        for (const op of objects(entry.ops).filter((candidate) => candidate.status === "MISS")) {
            lines.push(`${String(op.status)} ${String(entry.file)}: ${String(op.desc)}: ${String(op.reason ?? "")}`);
        }

        const failed = Array.isArray(entry.postConditionFailures) ? entry.postConditionFailures : [];
        for (const reason of failed) {
            lines.push(`FAILED ${String(entry.file)}: ${String(reason)}`);
        }
    }

    if (isJsonObject(report.retry) && typeof report.retry.file === "string") {
        const file = report.retry.file;
        const door = typeof report.retry.door === "string" ? RETRY_DOORS[report.retry.door] : undefined;
        lines.push("Next: fix only the failed op and send the same call again. Do not retype the whole batch.");
        if (!inlineInput) {
            // The call read a file: retry.file is that file, so the edit goes there and the same call reads it again.
            lines.push(`The input is the file ${file}. Edit only that op in it, then send the same call again.`);
        } else {
            lines.push("In a REPL: change that op in the variable that holds your edits, and pass the same variable.");
        }

        if (report.retry.door === "edits") {
            const place = objects(report.files)
                .flatMap((entry) => objects(entry.ops))
                .find((op) => op.status === "MISS" && typeof op.place === "string")?.place;
            lines.push(
                `Or send only the changed keys: { cwd, retry: "${file}", fix: { "${String(place ?? "[0]")}": { … } } }, with the options of this call.`
            );
        }

        if (inlineInput && door !== undefined) {
            // The retry keeps every other argument: dropping dryRun would turn a preview into a real write.
            lines.push(
                `Without a REPL: the input is saved 1:1 at ${file}. Edit only that op there, then send the same call with { ${door.fileKey}: "${file}" } in place of ${door.field}, keeping cwd, dryRun, diff, verify, verifyControl and sessionId as they were.`
            );
        }
    }

    if (report.exitCode === 3) {
        // written holds plain paths; a person reads a rename as its pair, which files[].renamedTo carries.
        const renamedFrom = new Map(
            objects(report.files)
                .filter((entry) => typeof entry.renamedTo === "string")
                .map((entry) => [String(entry.renamedTo), String(entry.file)])
        );
        const written = (Array.isArray(report.written) ? report.written.map(String) : []).map((file) => {
            const from = renamedFrom.get(file);
            return from === undefined ? file : `${from} → ${file}`;
        });
        lines.push(`The ${written.length} written file(s) keep the sweep: ${written.join(", ")}.`);
        lines.push(
            typeof report.backupDir === "string"
                ? `Undo everything with: ${shellCommandLine(["bun", FABLE_REPLACE_CLI_PATH, "--rollback", report.backupDir])}`
                : "No backup was taken, so there is nothing to roll back."
        );
        lines.push("Fix forward with a new call, or roll back. Never resend the same edits.");
    }

    if (stderr.length > 0) {
        lines.push("", ...stderr);
    }

    return lines.join("\n");
}

/** What to do after a failure with a short report. Its fields carry the reasons, so this never repeats them. */
function nextStep(report: Record<string, unknown>, args: Record<string, unknown>): string {
    // A temporary run keeps nothing: exit 3 there means a restore was blocked, whatever the command ended with.
    if (args.temporarily !== undefined && report.commandExit !== undefined) {
        if (Array.isArray(report.blocked) && report.blocked.length > 0) {
            return "The files in blocked stay changed: put each back from the backup it names before you go on.";
        }

        const command = report.commandExit === null ? "gave no exit status" : `exited ${String(report.commandExit)}`;
        return `Every file is back as it was. The command ${command}; read output.`;
    }

    if (report.exitCode === 3) {
        const undo =
            typeof report.undo === "string" ? `, or take the run back with { cwd, undo: "${report.undo}" }` : "";
        return `The files stay written. Fix forward with a new call${undo}. Never send the same edits again.`;
    }

    if (typeof report.retry !== "string") {
        return "";
    }

    // No file door takes answers to conflicts: editsFile beside resolve is two doors, and the call is refused.
    if (args.resolve !== undefined) {
        return "Nothing was written. Change only what failed, then send the call again with resolve and edits inline.";
    }

    if (args.edits !== undefined || args.retry !== undefined || args.editsFile !== undefined) {
        const place =
            /\[\d+\](?:\.ops\[\d+\])?/.exec(
                Array.isArray(report.missed) ? report.missed.join("\n") : String(report.error)
            )?.[0] ?? "[0]";
        return `Nothing was written. Do not send the batch again: send { cwd, retry: "${report.retry}", fix: { "${place}": { <only the keys that change> } } }, with every place that missed names and the options of this call.`;
    }

    const door = Object.values(RETRY_DOORS).find(({ field }) => args[field] !== undefined);
    if (door === undefined) {
        return `Nothing was written. Change only what failed in ${report.retry}, then send the same call again.`;
    }

    return `Nothing was written. Change only what failed and send the call again; without the input at hand, change it in the file of retry and send { ${door.fileKey} } in place of ${door.field}, with every other key as it was.`;
}

function shortFailure(report: Record<string, unknown>, args: Record<string, unknown>, stderr: string[]): ToolAnswer {
    const head = `genesis_replace: FAILED, exit ${String(report.exitCode)}. ${nextStep(report, args)}`.trimEnd();
    return failure(report, [head, ...stderr].join("\n"));
}

/** What one call hands the CLI. */
interface CliCall {
    flags: string[];
    cwd: string;
    stdin?: string;
    sessionId?: string;
}

/** `temporarily`: a command, or `{ command, expect }` when it must fail for the edits to be right. */
function temporaryRun(tool: string, args: Record<string, unknown>): string[] {
    if (!isJsonObject(args.temporarily)) {
        const command = optionalString(tool, args, "temporarily");
        return command === undefined ? [] : ["--temporarily", command];
    }

    refuseUnknownKeys(`${tool}: temporarily`, args.temporarily, ["command", "expect"]);
    const command = optionalString(`${tool}: temporarily`, args.temporarily, "command");
    if (command === undefined) {
        throw new Error(`${tool}: temporarily needs a command. Nothing was run.`);
    }

    const expected = optionalChoice(`${tool}: temporarily`, args.temporarily, "expect", ENDINGS);
    return ["--temporarily", command, ...(expected === undefined ? [] : ["--expect", expected])];
}

/** The CLI flags, cwd, stdin and session of one genesis_replace call; throws on an argument it refuses. */
function replaceCall(tool: string, args: Record<string, unknown>): CliCall {
    refuseUnknownKeys(tool, args, REPLACE_KEYS);
    const cwd = requireCwd(tool, args);
    const door = replaceDoor(args);
    const dryRun = optionalBoolean(tool, args, "dryRun") ?? false;
    const diff = optionalChoice(tool, args, "diff", DIFF_LEVELS) ?? "stat";
    const check = optionalChoice(tool, args, "check", CHECK_LEVELS);
    const verify = optionalString(tool, args, "verify");
    const verifyControl = optionalChoice(tool, args, "verifyControl", VERIFY_CONTROLS);
    const sessionId = optionalString(tool, args, "sessionId");
    const temporary = temporaryRun(tool, args);
    const waits =
        check === "full" ||
        check === "fast" ||
        verify !== undefined ||
        temporary.length > 0 ||
        args.prove !== undefined;
    const flags = [
        ...door.flags,
        "--json",
        "--cwd",
        cwd,
        ...(dryRun ? ["--dry"] : []),
        "--diff",
        diff,
        "--report",
        optionalChoice(tool, args, "report", REPORT_SIZES) ?? "short",
        ...(check ? ["--check", check] : []),
        ...(waits ? ["--time-limit-ms", String(TIME_LIMIT_MS)] : []),
        ...temporary,
        ...(verify ? ["--verify", verify] : []),
        ...(verifyControl ? ["--verify-control", verifyControl] : []),
    ];
    return { flags, cwd, stdin: door.stdin, sessionId };
}

/**
 * `genesis_replace`: one fable-replace run through the CLI's JSON door. A landed run answers the CLI's short answer
 * (`report: "full"`: its RunReportJson) as the structured content. Every failure (a MISS, a refusal, a red verify, a
 * CLI that gave no report) answers isError with that report as JSON in the one text block, plus a summary sentence.
 */
export async function handleGenesisReplace(
    given: Record<string, unknown>,
    deps: GenesisReplaceDeps = {}
): Promise<ToolAnswer> {
    const tool = "genesis_replace";
    let args: Record<string, unknown>;
    let call: CliCall;
    try {
        args = withFlatEdit(given);
        call = replaceCall(tool, args);
    } catch (error) {
        return usageFailure(error);
    }

    const result = await runCli({ tool, ...call, deps });
    const report = result.stoppedBy === "output-limit" ? undefined : childReport(result.stdout);
    if (!report || typeof report.ok !== "boolean") {
        return childFailure(tool, result);
    }

    const stderr = tail(result.stderr, STDERR_TAIL_LINES, "stderr");
    if (!report.ok) {
        return Array.isArray(report.files)
            ? failure(report, failureSummary(report, stderr, call.stdin !== undefined))
            : shortFailure(report, args, stderr);
    }

    return { text: SafeJSON.stringify(report, { strict: true }), structuredContent: report, isError: false };
}

/** The CLI flags and cwd of one genesis_replace_find call; throws on an argument it refuses. */
function findCall(tool: string, args: Record<string, unknown>): CliCall {
    refuseUnknownKeys(tool, args, FIND_KEYS);
    const cwd = requireCwd(tool, args);
    const pattern = optionalString(tool, args, "pattern");
    if (args.symbol !== undefined || args.heading !== undefined) {
        const { file, symbol, heading, part, at } = args;
        return {
            flags: ["--find-json", "-", "--cwd", cwd, "--json"],
            stdin: SafeJSON.stringify({ file, symbol, heading, part, at }, { strict: true }),
            cwd,
        };
    }

    if (pattern === undefined) {
        throw new Error(`${tool}: pattern is required, a literal or (with regex: true) a RegExp source.`);
    }

    const regex = optionalBoolean(tool, args, "regex") ?? false;
    const flags = args.flags === "" ? undefined : optionalString(tool, args, "flags");
    if (flags !== undefined && (!regex || !REGEX_FLAGS.test(flags))) {
        throw new Error(`${tool}: flags needs regex: true and only the letters dgimsuvy. Nothing was run.`);
    }

    const roots = optionalList(tool, args, "roots") ?? ["."];
    const exts = optionalList(tool, args, "exts");
    return {
        flags: ["--find-json", "-", "--cwd", cwd, "--json"],
        stdin: SafeJSON.stringify({ pattern, regex, flags, roots, exts }, { strict: true }),
        cwd,
    };
}

/**
 * `genesis_replace_find`: the recon of a pattern under roots, the CLI's ReconReport as the structured content. A
 * failure answers isError with a JSON report in the text, as genesis_replace does.
 */
export async function handleGenesisReplaceFind(
    args: Record<string, unknown>,
    deps: GenesisReplaceDeps = {}
): Promise<ToolAnswer> {
    const tool = "genesis_replace_find";
    let call: CliCall;
    try {
        call = findCall(tool, args);
    } catch (error) {
        return usageFailure(error);
    }

    const result = await runCli({ tool, ...call, deps });
    const report = result.stoppedBy === "output-limit" ? undefined : childReport(result.stdout);
    if (report?.ok === false) {
        return failure(report, `${tool}: FAILED, exit ${String(report.exitCode)}, error: ${String(report.error)}`);
    }

    const named = typeof report?.was === "string" || Array.isArray(report?.places);
    if (!report || (!named && (typeof report.total !== "number" || !Array.isArray(report.files)))) {
        return childFailure(tool, result);
    }

    return {
        text: SafeJSON.stringify(report, { strict: true }),
        structuredContent: report,
    };
}

export const GENESIS_REPLACE_DESCRIPTION = [
    "Edit files: verified edits, all or nothing, with a backup. In a code-mode REPL: " +
        'JSON.parse(await tools["mcp__genesis-tools__genesis_replace"](input)). Pass cwd (absolute) and one edit, flat, or ' +
        "edits: an array of edits of any files, which is one transaction. An edit is one of:",
    "- { file, find, replace }: find stands there once, else add count: <n>, all: true or at: <line>. find: { source, " +
        "flags } is a regex. A find that differs in white space only is taken when one place fits, with a ⚠️ warning; kind: 'fuzzy' asks for it in Python and YAML too.",
    "- { file, insertAfter | insertBefore: <text of a line, a part is enough>, text } or { file, append }.",
    "- By name (TS, JS, Swift, PHP): { file, symbol: 'parseRow' or 'Model.reset', part, replace, was }. part: 'body' is " +
        "what stands between the braces (the header, the braces and the doc comment stay), 'signature' the header before " +
        "them, 'params', 'doc' the comment above, 'whole' all of it with comment and attributes. In Markdown: { file, " +
        "heading: '## State', append }, or part: 'body' (all below the heading) or 'whole', with replace and was. " +
        "insertBefore | insertAfter: { symbol } or { heading }, with text, goes above the comment or below the end.",
    "  was proves that you know the text you replace: the whole file as you read it (in a script a variable, so it costs " +
        "nothing), or the token from genesis_replace_find { cwd, file, symbol (or an array), part } or from a refusal. When somebody " +
        "changed that place since, the call is refused and shows the change.",
    "- { move: { from: 'src/a.ts', symbol: 'notesDir' }, to: 'src/b.ts' }: code that goes to another file; in place of " +
        "symbol: lines: [12, 40] or between: { start, end }. Imports and importers follow (TS, Swift, PHP), a Swift member " +
        "lands in an extension of its type; visibility: 'widen' exports what must cross. Never retype code to move it.",
    "- imports: [{ from: './a', names: ['b'], types: ['C'] }] beside any edit of a file joins the import or adds its line " +
        "(Swift: [{ from: 'Kit' }]). Never quote an import line to add a name.",
    "- { file, ops: [<edits without file>], createWith, delete: true, renameTo, expectAfter, absentAfter }. ops also take " +
        "{ kind: 'replaceBlock', from: <first text>, to: <last text>, replace } and { kind: 'deleteBlock', from, to } (both " +
        "ends go too, unless keepFrom or keepTo is true), and a whole file: { kind: 'rewrite', content, expectSha256 }, " +
        "with the sha256 a dry run answers.",
    "In place of edits:",
    "- retry: <the file a refusal named>, fix: { '[3].ops[1]': { find: '…' } } sends a refused batch again with only the " +
        "keys that change, by the places missed names (null drops one). Never send the whole batch twice.",
    "- renameModule (a symbol, its file and its imports), spec (FRSPEC text of the fable-replace skill, for copies), or " +
        "specFile / renameModuleFile (the saved input a failed run names in retry).",
    "- conflicts: true lists the open merge conflicts (an array of ids: those, uncut); resolve: { <id>: 'ours' | " +
        "'theirs' | 'ours-then-theirs' | 'theirs-then-ours' | { text } } answers them and names the lines lost. edits " +
        "beside resolve change lines outside the blocks.",
    "- prove: { test, without: [<files>] } shows that a test fails without a change that is on disk and passes with " +
        "it. undo: <the undo id of an answer> takes a run back.",
    "The call writes your bytes and runs no check. It refuses an edit that leaves a script, JSON, YAML or TOML file " +
        "unparseable. Checks are optional and yours to decide: run the project's own checks once, at the end of a change. " +
        "check 'fast' also drops unused imports and formats the files; 'full' also runs the type check and the linked tests.",
    "temporarily: <command> (one command, no pipe and no &&) applies the edits, runs it and puts the files back. A check, " +
        "a verify, a temporary run and a proof end after 90 s as unknown: run a longer command with the CLI of the " +
        "fable-replace skill in a shell.",
    "Answer: wrote ['src/a.ts:12 +1 -1'], changes (such as 'parseRow (body): 28 lines became 9'), warnings (read each " +
        "⚠️), types, tests, undo. A failure THROWS in the REPL with that object in e.detail: exitCode 1 missed (nothing " +
        "written), 2 refused, 3 written but a check failed.",
].join("\n");

export const GENESIS_REPLACE_INPUT_SCHEMA: Record<string, unknown> = {
    type: "object",
    properties: {
        cwd: { type: "string", description: "absolute folder the paths start from, usually the repository root" },
        file: { type: "string", description: "one flat edit: its file; the edit's other keys stand beside it" },
        symbol: { type: "string", description: "a declaration by name: parseRow, Model.reset" },
        heading: { type: "string", description: "a Markdown section: ## State, or a path ## Build > ### Options" },
        part: { type: "string", enum: ["body", "signature", "params", "doc", "whole"] },
        was: { type: "string", description: "with replace by name: the file as you read it, or its token" },
        ops: { type: "array", items: { type: "object" }, description: "several edits of file" },
        find: { description: "the text to find, or { source, flags } for a regex" },
        replace: { type: "string" },
        count: { type: "number", description: "how often find must occur (default 1)" },
        all: { type: "boolean", description: "replace every occurrence" },
        at: {
            description:
                "with find: replace only the occurrence that starts on this line; with move: { after }, { before } or { replace: symbol }",
        },
        insertAfter: { description: "text of the line that text goes under, or { symbol } or { heading }" },
        insertBefore: { description: "text of the line that text goes above, or { symbol } or { heading }" },
        text: { type: "string", description: "whole lines to insert" },
        append: { type: "string", description: "text for the end of the file" },
        move: {
            type: "object",
            description: "one block to cut out of from and paste into to",
            properties: {
                from: { type: "string" },
                symbol: { type: "string", description: "the declaration, doc comment included" },
                lines: { type: "array", items: { type: "number" }, description: "[first, last]" },
                between: { type: "object", description: "{ start, end }: a text of the first and of the last line" },
            },
            required: ["from"],
        },
        to: { type: "string", description: "with move: the target file, made when it is not there" },
        visibility: { type: "string", enum: ["widen"], description: "with move: export or widen what must cross" },
        imports: { description: "beside file: [{ from, names, types, default, namespace }]; beside move: 'none'" },
        edits: { description: "an array of edits", type: "array", minItems: 1, items: { type: "object" } },
        spec: { type: "string", description: "FRSPEC text" },
        renameModule: {
            type: "object",
            properties: {
                file: { type: "string", description: "the file named after the symbol, e.g. src/Foo.ts" },
                symbol: { type: "string" },
                to: { type: "string", description: "the new name of the symbol and the file" },
                roots: { type: "array", items: { type: "string" }, description: "folders whose files are rewritten" },
                includeShadowed: { type: "boolean", description: "also files that declare their own symbol" },
            },
            required: ["file", "symbol", "to", "roots"],
        },
        retry: { type: "string", description: "the file that a refusal named in retry" },
        fix: { type: "object", description: "with retry: the keys that change, by place" },
        editsFile: { type: "string", description: "absolute path of saved edits" },
        specFile: { type: "string", description: "absolute path of a saved spec" },
        renameModuleFile: { type: "string", description: "absolute path of a saved renameModule" },
        conflicts: { description: "true: list the open merge conflicts under cwd; an array of ids: those, uncut" },
        resolve: { type: "object", description: "an answer per conflict id" },
        prove: {
            type: "object",
            properties: {
                test: { type: "string", description: "the test command" },
                without: { type: "array", items: { type: "string" }, description: "files put back for the first run" },
                against: { type: "string", description: "the revision they are put back to (default HEAD)" },
            },
            required: ["test", "without"],
        },
        undo: { type: "string", description: "the undo id of an earlier answer" },
        dryRun: { type: "boolean", description: "preview: nothing is written" },
        diff: { type: "string", enum: [...DIFF_LEVELS], description: "full: the answer carries each diff as text" },
        check: { type: "string", enum: [...CHECK_LEVELS], description: "default none" },
        temporarily: { description: "a command, or { command, expect: 'pass' | 'fail' }" },
        report: {
            type: "string",
            enum: [...REPORT_SIZES],
            description: "full: every op with its lines (default short)",
        },
        verify: { type: "string", description: "a command run in cwd after the write; red keeps the files" },
        verifyControl: {
            type: "string",
            enum: [...VERIFY_CONTROLS],
            description: "ts: first prove that verify fails on a planted type error and reports it",
        },
        sessionId: { type: "string", description: "the session that owns the backup, when the caller is unknown" },
    },
    required: ["cwd"],
};

export const GENESIS_REPLACE_FIND_DESCRIPTION =
    "Recon before an edit (read-only): where a literal or a regex occurs under roots, as JSON. In a code-mode REPL " +
    'call it as await tools["mcp__genesis-tools__genesis_replace_find"](input) and JSON.parse the result: ' +
    "{ v, pattern, roots, total, files: [{ file, count, declares, lines: ['12: the text'] }] }. count and total count " +
    "occurrences; lines are absent over 60 (linesLeftOut says how many), so narrow roots to see them. declares marks a file that declares an identifier-shaped pattern (its own symbol of that name). A failure " +
    "throws, with the report in e.detail. Use it to size a genesis_replace before you write one. With file and symbol (or " +
    "heading) in place of pattern it answers the text of that place, its lines and the was that a replace by name needs.";

export const GENESIS_REPLACE_FIND_INPUT_SCHEMA: Record<string, unknown> = {
    type: "object",
    properties: {
        cwd: { type: "string", description: "absolute path the roots start from" },
        pattern: { type: "string", description: "a literal, or with regex: true a RegExp source" },
        regex: { type: "boolean", description: "read pattern as a RegExp source (default false)" },
        flags: { type: "string", description: "RegExp flags with regex: true, e.g. i" },
        roots: { type: "array", items: { type: "string" }, description: 'folders to search (default ["."])' },
        exts: { type: "array", items: { type: "string" }, description: 'file extensions, e.g. [".ts", ".tsx"]' },
        file: { type: "string", description: "with symbol or heading: the file that holds it" },
        symbol: { description: "a declaration by name, or an array of names, in place of pattern" },
        heading: { description: "a Markdown section, or an array of them, in place of pattern" },
        part: { type: "string", enum: ["body", "signature", "params", "doc", "whole"], description: "default whole" },
        at: { type: "number", description: "the line of the declaration, when the name stands twice" },
    },
    required: ["cwd"],
    additionalProperties: false,
};
