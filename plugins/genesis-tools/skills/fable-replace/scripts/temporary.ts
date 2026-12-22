/**
 * Change files for the length of one command and put every byte back: `runTemporarily` (the ops of a batch) and
 * `prove` (the content of a revision). Before the first write a record goes to `journalHome()/pending/`, so a run
 * that is killed is undone by `restorePending` at the next start. A file is put back only while it still holds what
 * this run wrote.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { applyOps } from "./edit-one-file";
import { FableReplaceError } from "./internal";
import { journalHome } from "./journal";
import { run as runEdits } from "./sweep-many-files";
import type { FileEdit } from "./types";
import { checkVerifyCommand, trimOutput, VERIFY_TIMEOUT_MS, verifyUnknownReason } from "./verify-command";

export interface BlockedFile {
    file: string;
    reason: string;
}

export interface TemporaryResult {
    /** True only when the command ended as expected AND every file is back. */
    ok: boolean;
    /** Null when the command did not run or has no exit status. */
    exitCode: number | null;
    expected: "pass" | "fail";
    /** Absolute paths that hold their bytes from before the run again. */
    restored: string[];
    blocked: BlockedFile[];
    output: string[];
    /** Set when there is no verdict; `ok` is false then. */
    unknown?: string;
}

export interface ProofResult {
    proven: boolean;
    without: { exitCode: number | null; failure: string[] };
    /** `failure`: what the test printed when it did not pass with the change either. */
    with: { exitCode: number | null; failure?: string[] };
    reason: string;
}

/** The content one path holds during the run; null: it does not exist then. */
interface Change {
    abs: string;
    content: Buffer | null;
    mode?: number;
}

interface PendingFile {
    file: string;
    /** sha256 of the content before the run and during it; null: no file. */
    before: string | null;
    temporary: string | null;
    backup: string | null;
    mode: number | null;
}

interface PendingRecord {
    v: 1;
    pid: number;
    /** Start time of that process, so a reused pid is not taken for the owner. */
    started: string | null;
    /** The owner is done and could not put everything back. */
    finished: boolean;
    files: PendingFile[];
    /** Folders the run had to make, the deepest first. */
    dirs: string[];
}

interface Restored {
    restored: string[];
    blocked: BlockedFile[];
}

interface CommandRun {
    exitCode: number | null;
    lines: string[];
    unknown?: string;
}

const OUTPUT_HEAD_LINES = 10;
const OUTPUT_TAIL_LINES = 30;
const OUTPUT_MAX_BYTES = 16 * 1024 * 1024;
/** After the command ends, a process it left behind may hold the pipes open. */
const DRAIN_MS = 500;
const EXIT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const pendingDir = (): string => path.join(journalHome(), "pending");

const hashOf = (content: Buffer | null): string | null =>
    content === null ? null : createHash("sha256").update(content).digest("hex");

const errorCode = (err: unknown): string | undefined =>
    typeof err === "object" && err !== null && "code" in err && typeof err.code === "string" ? err.code : undefined;

const readOrNull = (abs: string): Buffer | null => {
    try {
        return fs.readFileSync(abs);
    } catch (err) {
        if (errorCode(err) === "ENOENT") {
            return null;
        }

        throw err;
    }
};

/** Null when `ps` gave no answer. It exits 1 and prints nothing for a process that does not exist. */
const processInfo = (pid: number): { dead: boolean; started: string } | null => {
    // lint-rules-ignore: the skill folder runs without this repository, so the kernel readers cannot be imported
    const ps = spawnSync("ps", ["-o", "state=,lstart=", "-p", String(pid)], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    });
    if (ps.status === 1 && ps.stdout === "" && ps.stderr === "") {
        return { dead: true, started: "" };
    }

    const line = ps.status === 0 ? ps.stdout.trim() : "";
    const at = line.indexOf(" ");
    return at < 0 ? null : { dead: line.startsWith("Z"), started: line.slice(at).trim() };
};

/** A process that cannot be told apart from the owner counts as alive: its files are left alone. */
const ownerAlive = (record: PendingRecord): boolean => {
    if (record.finished) {
        return false;
    }

    const info = processInfo(record.pid);
    if (info === null) {
        return true;
    }

    return !info.dead && (record.started === null || info.started === record.started);
};

const saveRecord = (recordPath: string, record: PendingRecord): void => {
    const temp = `${recordPath}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(record, null, 2), { mode: 0o600 });
    fs.renameSync(temp, recordPath);
};

const isPendingRecord = (value: unknown): value is PendingRecord =>
    typeof value === "object" &&
    value !== null &&
    "v" in value &&
    value.v === 1 &&
    "pid" in value &&
    typeof value.pid === "number" &&
    "files" in value &&
    Array.isArray(value.files) &&
    "dirs" in value &&
    Array.isArray(value.dirs);

const loadRecord = (recordPath: string): PendingRecord | null => {
    const value: unknown = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    return isPendingRecord(value) ? value : null;
};

const listRecords = (): string[] => {
    try {
        return fs
            .readdirSync(pendingDir())
            .filter((name) => name.endsWith(".json"))
            .map((name) => path.join(pendingDir(), name));
    } catch (err) {
        if (errorCode(err) === "ENOENT") {
            return [];
        }

        throw err;
    }
};

const backupDirOf = (recordPath: string): string => recordPath.replace(/\.json$/, ".backup");

const restoreFile = (entry: PendingFile): string | null => {
    const current = hashOf(readOrNull(entry.file));
    if (current === entry.before) {
        return null;
    }

    if (current !== entry.temporary) {
        return "it changed during the run, so it was not overwritten";
    }

    if (entry.backup === null) {
        fs.unlinkSync(entry.file);
        return null;
    }

    const original = fs.readFileSync(entry.backup);
    if (hashOf(original) !== entry.before) {
        return "its backup does not hold the content from before the run";
    }

    fs.mkdirSync(path.dirname(entry.file), { recursive: true });
    fs.writeFileSync(entry.file, original);
    if (entry.mode !== null) {
        fs.chmodSync(entry.file, entry.mode);
    }

    return null;
};

/** Put back what a record names. The record goes away only when every file is back. */
const restoreRecord = (recordPath: string, record: PendingRecord): Restored => {
    const report: Restored = { restored: [], blocked: [] };
    for (const entry of record.files) {
        let problem: string | null;
        try {
            problem = restoreFile(entry);
        } catch (err) {
            problem = `it could not be put back: ${String(err)}`;
        }

        if (problem === null) {
            report.restored.push(entry.file);
            continue;
        }

        const kept = entry.backup === null ? "the run had created it" : `backup: ${entry.backup}`;
        report.blocked.push({ file: entry.file, reason: `${problem}; ${kept} (record: ${recordPath})` });
    }

    for (const dir of record.dirs) {
        try {
            fs.rmdirSync(dir);
        } catch (err) {
            if (errorCode(err) !== "ENOENT" && errorCode(err) !== "ENOTEMPTY") {
                console.error(`could not remove the folder ${dir} that the run made: ${String(err)}`);
            }
        }
    }

    if (report.blocked.length === 0) {
        fs.rmSync(recordPath, { force: true });
        fs.rmSync(backupDirOf(recordPath), { recursive: true, force: true });
    } else {
        saveRecord(recordPath, { ...record, finished: true });
    }

    return report;
};

/**
 * Put back what a dead run left changed. Call it at the start of every engine run: with nothing pending it is one
 * `readdir`. A record of a live process is left alone. It never throws.
 */
export const restorePending = (): Restored => {
    const report: Restored = { restored: [], blocked: [] };
    let records: string[];
    try {
        records = listRecords();
    } catch (err) {
        report.blocked.push({ file: pendingDir(), reason: `the pending records are unreadable: ${String(err)}` });
        return report;
    }

    for (const recordPath of records) {
        try {
            const record = loadRecord(recordPath);
            if (record === null) {
                report.blocked.push({ file: recordPath, reason: "unreadable record: not a pending record" });
                continue;
            }

            if (ownerAlive(record)) {
                continue;
            }

            const one = restoreRecord(recordPath, record);
            report.restored.push(...one.restored);
            report.blocked.push(...one.blocked);
        } catch (err) {
            // The owner of a record may remove it between the listing and the read.
            if (errorCode(err) !== "ENOENT") {
                report.blocked.push({ file: recordPath, reason: `unreadable record: ${String(err)}` });
            }
        }
    }

    return report;
};

const killGroup = (pid: number): void => {
    try {
        if (process.platform === "win32") {
            spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)]);
        } else {
            // pid-verified: negative pid = the process group of the child this run just spawned
            process.kill(-pid, "SIGKILL");
        }
    } catch (err) {
        // macOS answers EPERM, not ESRCH, when only an exited, not yet reaped process is left in the group.
        if (errorCode(err) !== "ESRCH" && errorCode(err) !== "EPERM") {
            console.error(`could not stop the command's processes (group ${pid}): ${String(err)}`);
        }
    }
};

/** Both streams captured (stdout, then stderr), stdin closed, the whole process group under one deadline. */
const runCommand = ({
    command,
    cwd,
    timeoutMs,
    onStart,
}: {
    command: string;
    cwd: string;
    timeoutMs: number;
    onStart?: (pid: number) => void;
}): Promise<CommandRun> =>
    new Promise((resolve) => {
        const started = Date.now();
        const child = spawn(command, {
            shell: true,
            cwd,
            detached: process.platform !== "win32",
            stdio: ["ignore", "pipe", "pipe"],
        });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let size = 0;
        const keep = (chunks: Buffer[]) => (chunk: Buffer) => {
            chunks.push(chunk);
            size += chunk.length;
            while (size > OUTPUT_MAX_BYTES && chunks.length > 1) {
                size -= chunks.shift()?.length ?? 0;
            }
        };
        child.stdout?.on("data", keep(stdout));
        child.stderr?.on("data", keep(stderr));
        if (child.pid !== undefined) {
            onStart?.(child.pid);
        }

        let timedOut = false;
        let drain: ReturnType<typeof setTimeout> | undefined;
        const deadline = setTimeout(() => {
            timedOut = true;
            if (child.pid !== undefined) {
                killGroup(child.pid);
            }
        }, timeoutMs);
        let settled = false;
        const settle = ({ code, signal, error }: { code: number | null; signal: string | null; error?: string }) => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(deadline);
            clearTimeout(drain);
            if (child.pid !== undefined) {
                // Nothing the command left behind may write after the files are back.
                killGroup(child.pid);
            }

            child.stdout?.destroy();
            child.stderr?.destroy();
            const text = stripVTControlCharacters(`${Buffer.concat(stdout)}${Buffer.concat(stderr)}`);
            const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
            let unknown: string | undefined;
            if (timedOut || code === null) {
                const ms = Date.now() - started;
                unknown = verifyUnknownReason({ timedOut, buffered: false, signal, ms, error });
            } else if (code === 126 || code === 127) {
                unknown = `the command could not be started (exit ${code})`;
            }

            resolve({ exitCode: timedOut ? null : code, lines, unknown });
        };
        child.on("error", (err) => settle({ code: null, signal: null, error: err.message }));
        child.on("close", (code, signal) => settle({ code, signal }));
        child.on("exit", (code, signal) => {
            drain = setTimeout(() => settle({ code, signal }), DRAIN_MS);
        });
    });

/** Symlinks resolved, also for a file (or a folder) that does not exist now. */
const realPath = (abs: string): string => {
    const parent = path.dirname(abs);
    if (fs.existsSync(abs)) {
        return fs.realpathSync(abs);
    }

    return parent === abs ? abs : path.join(realPath(parent), path.basename(abs));
};

const missingDirs = (dir: string): string[] => {
    const missing: string[] = [];
    let current = dir;
    while (!fs.existsSync(current) && path.dirname(current) !== current) {
        missing.push(current);
        current = path.dirname(current);
    }

    return missing;
};

const writeRecord = (changes: Change[]): { recordPath: string; record: PendingRecord } => {
    const id = `${Date.now().toString(36)}-${process.pid}-${randomBytes(4).toString("hex")}`;
    const recordPath = path.join(pendingDir(), `${id}.json`);
    const backupDir = backupDirOf(recordPath);
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const dirs = new Set<string>();
    const files = changes.map((change, index): PendingFile => {
        const before = readOrNull(change.abs);
        let backup: string | null = null;
        if (before !== null) {
            backup = path.join(backupDir, `${index}-${path.basename(change.abs)}`);
            fs.writeFileSync(backup, before, { mode: 0o600 });
        }

        for (const dir of change.content === null ? [] : missingDirs(path.dirname(change.abs))) {
            dirs.add(dir);
        }

        return {
            // One spelling per file, so two runs through /tmp and /private/tmp see that they share it.
            file: realPath(change.abs),
            before: hashOf(before),
            temporary: hashOf(change.content),
            backup,
            mode: before === null ? null : fs.statSync(change.abs).mode & 0o7777,
        };
    });
    const record: PendingRecord = {
        v: 1,
        pid: process.pid,
        started: processInfo(process.pid)?.started ?? null,
        finished: false,
        files,
        dirs: [...dirs].sort((a, b) => b.length - a.length),
    };
    saveRecord(recordPath, record);
    return { recordPath, record };
};

/** Two temporary runs on one file would each take the other's content for the original. */
const refuseSharedFiles = (ownPath: string, own: PendingRecord): void => {
    const mine = new Set(own.files.map((entry) => entry.file));
    for (const recordPath of listRecords()) {
        if (recordPath === ownPath) {
            continue;
        }

        let other: PendingRecord | null;
        try {
            other = loadRecord(recordPath);
        } catch (err) {
            console.error(`skipping the unreadable pending record ${recordPath}: ${String(err)}`);
            continue;
        }

        const shared = other?.files.find((entry) => mine.has(entry.file));
        if (other !== null && shared !== undefined && ownerAlive(other)) {
            fs.rmSync(ownPath, { force: true });
            fs.rmSync(backupDirOf(ownPath), { recursive: true, force: true });
            throw new FableReplaceError(
                `another temporary run (pid ${other.pid}) already holds ${shared.file}. Nothing was written.`,
                2
            );
        }
    }
};

/** Write the changes, run the command, put the files back, also on a signal or a `process.exit`. */
const runSwapped = async ({
    cwd,
    changes,
    command,
    timeoutMs,
}: {
    cwd: string;
    changes: Change[];
    command: string;
    timeoutMs: number;
}): Promise<{ run: CommandRun; restored: string[]; blocked: BlockedFile[] }> => {
    const { recordPath, record } = writeRecord(changes);
    refuseSharedFiles(recordPath, record);

    let commandPid: number | undefined;
    let back: Restored | undefined;
    const restore = (): Restored => {
        back ??= restoreRecord(recordPath, record);
        return back;
    };
    const stop = (): void => {
        if (commandPid !== undefined) {
            killGroup(commandPid);
        }

        restore();
    };
    const release = (): void => {
        process.off("exit", stop);
        for (const signal of EXIT_SIGNALS) {
            process.off(signal, onSignal);
        }
    };
    const onSignal = (signal: NodeJS.Signals): void => {
        stop();
        release();
        // With no other listener the signal must still end this process, as it would have.
        if (process.listenerCount(signal) === 0) {
            // pid-verified: this process
            process.kill(process.pid, signal);
        }
    };
    process.on("exit", stop);
    for (const signal of EXIT_SIGNALS) {
        process.on(signal, onSignal);
    }

    let run: CommandRun;
    try {
        for (const change of changes) {
            if (change.content === null) {
                fs.rmSync(change.abs, { force: true });
                continue;
            }

            fs.mkdirSync(path.dirname(change.abs), { recursive: true });
            fs.writeFileSync(change.abs, change.content);
            if (change.mode !== undefined) {
                fs.chmodSync(change.abs, change.mode);
            }
        }

        run = await runCommand({
            command,
            cwd,
            timeoutMs,
            onStart: (pid) => {
                commandPid = pid;
            },
        });
    } finally {
        restore();
        release();
    }

    return { run, ...restore() };
};

const refuseCommand = (name: "run" | "test", command: string): void => {
    const { refusal } = checkVerifyCommand(command);
    if (refusal !== undefined) {
        throw new FableReplaceError(refusal.replace(/^--verify/, name), 2);
    }
};

/** The content of each path while the edits are applied. The engine's dry run has already accepted the batch. */
const plannedChanges = (cwd: string, edits: FileEdit[]): Change[] => {
    const changes: Change[] = [];
    for (const edit of edits) {
        const abs = path.resolve(cwd, edit.file);
        if (edit.gitMove === true) {
            throw new FableReplaceError(`${edit.file}: gitMove changes the git index; a temporary run cannot.`, 2);
        }

        if (edit.delete) {
            if (fs.lstatSync(abs).isSymbolicLink()) {
                throw new FableReplaceError(`${edit.file}: a temporary run cannot delete a symlink.`, 2);
            }

            changes.push({ abs, content: null });
            continue;
        }

        const before = readOrNull(abs)?.toString("utf8") ?? edit.createWith ?? "";
        const content = Buffer.from(applyOps(before, edit.ops ?? []).content, "utf8");
        const target = edit.renameTo === undefined ? abs : path.resolve(cwd, edit.renameTo);
        if (target === abs) {
            changes.push({ abs, content });
            continue;
        }

        const source = fs.statSync(abs, { throwIfNoEntry: false });
        if (source !== undefined && fs.statSync(target, { throwIfNoEntry: false })?.ino === source.ino) {
            throw new FableReplaceError(`${edit.file}: a temporary run cannot rename a file onto itself.`, 2);
        }

        changes.push({ abs: target, content, mode: source === undefined ? undefined : source.mode & 0o7777 });
        changes.push({ abs, content: null });
    }

    return changes.filter((change) => hashOf(change.content) !== hashOf(readOrNull(change.abs)));
};

const shortOutput = (lines: string[]): string[] =>
    trimOutput({ lines, head: OUTPUT_HEAD_LINES, tail: OUTPUT_TAIL_LINES });

/**
 * Apply the edits, run the command, put every file back. A batch the engine refuses, a command with an operator that
 * hides its exit status, or a file another temporary run holds throws before anything is written.
 */
export const runTemporarily = async ({
    cwd,
    edits,
    run,
    expect = "pass",
    timeoutMs = VERIFY_TIMEOUT_MS,
}: {
    cwd: string;
    edits: FileEdit[];
    run: string;
    expect?: "pass" | "fail";
    timeoutMs?: number;
}): Promise<TemporaryResult> => {
    restorePending();
    refuseCommand("run", run);
    await runEdits({ edits, cwd, dryRun: true, diff: "none", verbose: false });
    const changes = plannedChanges(cwd, edits);
    if (changes.length === 0) {
        return {
            ok: false,
            exitCode: null,
            expected: expect,
            restored: [],
            blocked: [],
            output: [],
            unknown: "the edits changed no file, so the command was not run",
        };
    }

    const done = await runSwapped({ cwd, changes, command: run, timeoutMs });
    const { exitCode, lines, unknown } = done.run;
    const asExpected = unknown === undefined && (exitCode === 0) === (expect === "pass");
    return {
        ok: asExpected && done.blocked.length === 0,
        exitCode,
        expected: expect,
        restored: done.restored,
        blocked: done.blocked,
        output: shortOutput(lines),
        unknown,
    };
};

const NO_TEST =
    /No tests found|did not match any test files|had no matches|No test files found|No tests to run|\bRan 0 tests\b/i;

/** A green run in which every test was skipped checked nothing. */
const NONE_RAN = /^\s*0 pass\s*$|\bTests\s+\d+ skipped \(\d+\)/m;

/** A printed assertion: the test ran and compared something. */
const ASSERTION = /\bexpect\((received|actual)\)|^\s*(Expected|Received)[^\n:]{0,20}:\s|AssertionError|ERR_ASSERTION/m;

/** Failures that say nothing about the behaviour under test, the narrowest first. */
const OTHER_FAILURES: [RegExp, string][] = [
    [
        /Export named .+ not found|does not provide an export named|is not exported by/i,
        "an export the test needs is missing",
    ],
    [
        /Cannot find (module|package)|Could not resolve|MODULE_NOT_FOUND|Module not found|ModuleNotFoundError|ImportError/i,
        "a module does not resolve",
    ],
    [/SyntaxError|Parse ?Error|Transform failed|^error: (Expected|Unexpected)\b/im, "the source does not parse"],
    [/\berror TS\d+|\bTypeError\b/, "it fails with a type error, not with a failed assertion"],
];

/** Why the run without the change proves nothing; null when it is a real failure. */
const notAProof = (run: CommandRun): string | null => {
    if (run.unknown !== undefined) {
        return `unknown without the change: ${run.unknown}`;
    }

    if (run.exitCode === 0) {
        return "the test passes without the change too, so it cannot fail for it";
    }

    const output = run.lines.join("\n");
    if (NO_TEST.test(output)) {
        return "no test was found without the change";
    }

    if (ASSERTION.test(output)) {
        return null;
    }

    const other = OTHER_FAILURES.find(([pattern]) => pattern.test(output));
    return other === undefined ? null : `without the change ${other[1]}, so this is not the failure to prove`;
};

const git = (cwd: string, args: string[]): { ok: boolean; stdout: Buffer; problem: string } => {
    const child = spawnSync("git", ["--literal-pathspecs", ...args], { cwd, maxBuffer: 512 * 1024 * 1024 });
    return {
        ok: child.status === 0,
        stdout: child.stdout ?? Buffer.alloc(0),
        problem: child.error?.message ?? String(child.stderr ?? "").trim(),
    };
};

/**
 * What each file of `without` holds at `against`, as a checkout would write it. With no `against` that is HEAD, or
 * HEAD~1 when every file still equals HEAD. A string answer says why there is nothing to compare with.
 */
const oldContents = ({
    cwd,
    without,
    against,
}: {
    cwd: string;
    without: string[];
    against?: string;
}): { changes: Change[]; revision: string; same: string[] } | string => {
    if (without.length === 0) {
        return "`without` names no file";
    }

    const top = git(cwd, ["rev-parse", "--show-toplevel"]);
    if (!top.ok) {
        return `not a git repository, or git could not run, so there is no old version: ${top.problem}`;
    }

    const root = fs.realpathSync(top.stdout.toString("utf8").replace(/\r?\n$/, ""));
    const files = [...new Set(without.map((file) => path.resolve(cwd, file)))];
    for (const abs of files) {
        const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
        if (stat !== undefined && !stat.isFile()) {
            return `${abs} is not a plain file`;
        }
    }

    const read = (revision: string): { changes: Change[]; same: string[] } | string => {
        if (!git(root, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]).ok) {
            return `${revision} is not a commit here`;
        }

        const changes: Change[] = [];
        const same: string[] = [];
        for (const abs of files) {
            const name = path.relative(root, realPath(abs)).split(path.sep).join("/");
            const listed = git(root, ["ls-tree", "-z", revision, "--", name]);
            const blob =
                listed.ok && listed.stdout.length > 0
                    ? git(root, ["cat-file", "--filters", `${revision}:${name}`])
                    : undefined;
            if (!listed.ok || blob?.ok === false) {
                return `git could not read ${name} at ${revision}: ${blob?.problem ?? listed.problem}`;
            }

            const gitMode = blob === undefined ? "" : listed.stdout.toString("utf8").slice(0, 6);
            if (gitMode === "120000") {
                return `${name} is a symlink at ${revision}`;
            }

            const content = blob?.stdout ?? null;
            if (hashOf(content) === hashOf(readOrNull(abs))) {
                same.push(name);
            }

            // A script that is gone now must still be executable for the run.
            const mode = gitMode === "100755" && !fs.existsSync(abs) ? 0o755 : undefined;
            changes.push({ abs, content, mode });
        }

        return { changes, same };
    };

    let revision = against ?? "HEAD";
    let found = read(revision);
    if (against === undefined && typeof found !== "string" && found.same.length === files.length) {
        const equal = found.same.join(", ");
        revision = "HEAD~1";
        found = read(revision);
        if (typeof found === "string") {
            return `${equal} equals HEAD, and HEAD~1 cannot be used: ${found}`;
        }
    }

    if (typeof found === "string") {
        return found;
    }

    const absent = found.changes.find((change) => change.content === null && !fs.existsSync(change.abs));
    if (absent !== undefined) {
        return `${absent.abs} does not exist now and did not exist at ${revision}`;
    }

    if (found.same.length === files.length) {
        return `${found.same.join(", ")} is the same at ${revision}: there is nothing to take away`;
    }

    return { ...found, revision };
};

/**
 * Run `test` with the files in `without` as they were at `against`, then with their present content. Proven only when
 * it fails in the first run for a reason that is about the change, and passes in the second.
 */
export const prove = async ({
    cwd,
    test,
    without,
    against,
    timeoutMs = VERIFY_TIMEOUT_MS,
}: {
    cwd: string;
    test: string;
    without: string[];
    against?: string;
    timeoutMs?: number;
}): Promise<ProofResult> => {
    restorePending();
    refuseCommand("test", test);
    const unproven = (
        reason: string,
        failed: ProofResult["without"] = { exitCode: null, failure: [] }
    ): ProofResult => ({ proven: false, without: failed, with: { exitCode: null }, reason });

    const old = oldContents({ cwd, without, against });
    if (typeof old === "string") {
        return unproven(old);
    }

    const changes = old.changes.filter((change) => hashOf(change.content) !== hashOf(readOrNull(change.abs)));
    const first = await runSwapped({ cwd, changes, command: test, timeoutMs });
    const failed = { exitCode: first.run.exitCode, failure: shortOutput(first.run.lines) };
    if (first.blocked.length > 0) {
        const held = first.blocked.map((b) => `${b.file}: ${b.reason}`).join("; ");
        return unproven(`not every file is back, so the second run was not made. ${held}`, failed);
    }

    const second = await runCommand({ command: test, cwd, timeoutMs });
    let reason = notAProof(first.run);
    if (reason === null && second.unknown !== undefined) {
        reason = `unknown with the change: ${second.unknown}`;
    } else if (reason === null && second.exitCode !== 0) {
        reason = `the test fails with the change too (exit ${second.exitCode})`;
    } else if (reason === null && [NO_TEST, NONE_RAN].some((pattern) => pattern.test(second.lines.join("\n")))) {
        reason = "no test ran with the change";
    }

    const unchanged = old.same.length === 0 ? "" : `; ${old.same.join(", ")} did not differ from it`;
    const compared = `against ${old.revision}${unchanged}`;
    return {
        proven: reason === null,
        without: failed,
        with: {
            exitCode: second.exitCode,
            ...(second.exitCode === 0 ? {} : { failure: shortOutput(second.lines) }),
        },
        reason: `${reason ?? "it fails without the change and passes with it"} (${compared})`,
    };
};
