/**
 * fable-replace — BACKUP AND ROLLBACK. The undo story.
 *
 * `backupDir` snapshots every file the sweep is about to touch, plus a manifest,
 * BEFORE anything is written. After the write phase the manifest also records a
 * hash of what the sweep produced.
 *
 * `rollback(dir)` restores byte-for-byte — but SKIPS any file whose content changed
 * after the sweep wrote it (a hand edit, a formatter, a later sweep) and reports it
 * as drifted, because restoring it would destroy work the snapshot never saw. Pass
 * `force: true` to restore those too. A side effect worth knowing: stacked
 * sweeps therefore refuse to unwind out of order.
 *
 * Never point two sweeps at one backupDir — the second overwrites the first
 * snapshot. The runner refuses this in pre-flight.
 *
 * A rename the sweep staged with `git mv` is recorded in the manifest too
 * (`recordGitMove`), and `rollback()` unstages it before it restores the files.
 */

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { projectOf, sessionScratchPath } from "../../../hooks/session-scratch";
import { HARNESS_FACTS, HARNESS_IDS, type Harness } from "../../../lib/Generated/harness-facts";
import { FableReplaceError } from "./internal";
import { parseJson, stringifyJson } from "./json";
import type { PruneParams, PruneReport, RollbackParams, RollbackReport, WriteBackupParams } from "./types";

interface BackupManifestEntry {
    /** Absolute original path. */
    original: string;
    /** File name inside the backup dir, or null when the file did not exist (created/renamed targets). */
    stored: string | null;
    /**
     * sha256 of what the sweep WROTE to `original`, filled in after the write phase
     * (null when the sweep deleted the file). `rollback()` compares against it, so an
     * edit made by hand after the sweep is never silently overwritten.
     */
    hashAfter?: string | null;
    /** True when the content changed while the verify command or the linked tests ran: `hashAfter` stays what the sweep wrote. */
    changedDuringVerify?: true;
}

/** A rename the sweep staged with `git mv`, both paths absolute. */
interface GitMove {
    from: string;
    to: string;
    root?: string;
    indexPaths?: [string, string];
    indexBefore?: string;
    indexAfter?: string;
}

interface BackupManifest {
    createdAt: string;
    entries: BackupManifestEntry[];
    /** Absent in a manifest written before git moves existed, which reads the same as an empty list. */
    gitMoves?: GitMove[];
    /** Folders the sweep made for a new file: `leaf` up to `top`. A rollback removes the ones left empty. */
    createdDirs?: { top: string; leaf: string }[];
}

const MANIFEST_NAME = "fable-replace-manifest.json";

const updateManifest = (manifestPath: string, value: BackupManifest): void => {
    const temp = `${manifestPath}.${randomBytes(6).toString("hex")}.tmp`;
    try {
        fs.writeFileSync(temp, stringifyJson(value, 2), { flag: "wx", mode: 0o600 });
        fs.renameSync(temp, manifestPath);
    } finally {
        if (fs.existsSync(temp)) {
            fs.unlinkSync(temp);
        }
    }
};

const hashOf = (file: string): string | null => {
    if (!fs.existsSync(file)) {
        return null;
    }
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
};

/** Is `dir` already holding a manifest from an earlier sweep? */
export const backupDirInUse = (dir: string): string | null => {
    const manifestPath = path.join(dir, MANIFEST_NAME);
    if (!fs.existsSync(manifestPath)) {
        return null;
    }
    try {
        return (
            (parseJson(fs.readFileSync(manifestPath, "utf8")) as { createdAt?: string }).createdAt ?? "an earlier run"
        );
    } catch {
        return "an unreadable earlier manifest";
    }
};

export const writeBackup = ({ dir, files, overwrite = false }: WriteBackupParams): void => {
    fs.mkdirSync(dir, { recursive: true });
    const manifestPath = path.join(dir, MANIFEST_NAME);
    const createdAt = new Date().toISOString();
    // Reserve the dir BEFORE any byte is copied. The stored names are deterministic
    // (0000-<name>), so a second writer that copied first would overwrite the first
    // snapshot's originals and only then fail on the manifest. "wx" fails when the manifest
    // already exists, and the pre-flight `backupDirInUse` check cannot cover two sweeps
    // racing past it. The loser fails loudly here, with the winner's snapshot intact.
    try {
        fs.writeFileSync(manifestPath, stringifyJson({ createdAt, entries: [] }, 2), { flag: overwrite ? "w" : "wx" });
    } catch (err) {
        throw new FableReplaceError(
            `backup dir ${dir} gained a manifest while this sweep was starting: another sweep is using it. Give this run its own backupDir (scratchDir("my-sweep")). Nothing was written. (${String(err)})`,
            2
        );
    }

    const entries: BackupManifestEntry[] = [];
    let i = 0;
    for (const file of files) {
        if (fs.existsSync(file)) {
            const stored = `${String(i).padStart(4, "0")}-${path.basename(file)}`;
            fs.copyFileSync(file, path.join(dir, stored));
            entries.push({ original: file, stored });
        } else {
            entries.push({ original: file, stored: null });
        }
        i += 1;
    }
    fs.writeFileSync(manifestPath, stringifyJson({ createdAt, entries }, 2));
};

/**
 * Record what the sweep actually wrote, so `rollback()` can detect a file that
 * changed again afterwards. Called once, after the write phase succeeds.
 */
export const recordPostWriteHashes = (dir: string): void => {
    const manifestPath = path.join(dir, MANIFEST_NAME);
    if (!fs.existsSync(manifestPath)) {
        return;
    }
    const manifest = parseJson(fs.readFileSync(manifestPath, "utf8")) as {
        createdAt: string;
        entries: BackupManifestEntry[];
    };
    for (const entry of manifest.entries) {
        try {
            entry.hashAfter = hashOf(entry.original);
        } catch (err) {
            // A verify command may have turned the path into a directory or made it
            // unreadable. Without a hash the rollback restores it with no drift check, the
            // right default for a path this run can no longer describe.
            entry.hashAfter = undefined;
            console.error(
                `! could not hash ${entry.original} after the write (${String(err)}); its rollback skips the drift check`
            );
        }
    }
    updateManifest(manifestPath, manifest);
};

/**
 * After a verify command or the linked tests: mark every file that no longer holds what the sweep wrote, and answer
 * them. The command or anybody else may have written it, and nothing tells the two apart, so the recorded hash stays
 * and the undo keeps the file unless it is forced.
 */
export const markChangedDuringVerify = (dir: string): string[] => {
    const manifestPath = path.join(dir, MANIFEST_NAME);
    if (!fs.existsSync(manifestPath)) {
        return [];
    }

    const manifest = parseJson(fs.readFileSync(manifestPath, "utf8")) as BackupManifest;
    const changed: string[] = [];
    for (const entry of manifest.entries) {
        if (entry.hashAfter === undefined) {
            continue;
        }

        let now: string | null | undefined;
        try {
            now = hashOf(entry.original);
        } catch {
            // A folder or an unreadable path: not what the sweep wrote.
        }

        if (now !== entry.hashAfter) {
            entry.changedDuringVerify = true;
            changed.push(entry.original);
        }
    }

    updateManifest(manifestPath, manifest);
    return changed;
};

/**
 * Record the folders a sweep made for a new file (`top` is what `fs.mkdirSync(leaf, { recursive: true })` returned),
 * so `rollback()` removes them again when they are empty. Call it after `writeBackup` (the manifest must exist).
 */
export const recordCreatedDirs = (backupDir: string, dirs: { top: string; leaf: string }): void => {
    const manifestPath = path.join(backupDir, MANIFEST_NAME);
    if (!fs.existsSync(manifestPath)) {
        return;
    }

    const manifest = parseJson(fs.readFileSync(manifestPath, "utf8")) as BackupManifest;
    manifest.createdDirs = [...(manifest.createdDirs ?? []), dirs];
    updateManifest(manifestPath, manifest);
};

/** Remove the folders a sweep made, deepest first, each only while it is empty. */
const removeCreatedDirs = (dirs: { top: string; leaf: string }[]): void => {
    for (const { top, leaf } of [...dirs].reverse()) {
        let dir = path.resolve(leaf);
        const stop = path.resolve(top);
        while (dir === stop || dir.startsWith(`${stop}${path.sep}`)) {
            try {
                fs.rmdirSync(dir);
                console.log(`↩ removed the folder it made: ${dir}`);
            } catch {
                // Not empty (another file lives there) or gone already: the folders above it stay too.
                break;
            }

            dir = path.dirname(dir);
        }
    }
};

/**
 * Record a rename staged with `git mv` in the backup's manifest, so `rollback()` can unstage it: restoring the files
 * alone would leave the index holding the rename, and `git status` would show a deleted source and an added target.
 * Call it after `writeBackup` (the manifest must exist).
 */
export const recordGitMove = (backupDir: string, move: { from: string; to: string }): void => {
    const manifestPath = path.join(backupDir, MANIFEST_NAME);
    if (!fs.existsSync(manifestPath)) {
        throw new Error(`No ${MANIFEST_NAME} in ${backupDir}: write the backup before recording a git move`);
    }

    const manifest = parseJson(fs.readFileSync(manifestPath, "utf8")) as BackupManifest;
    const root = spawnSync("git", ["rev-parse", "--show-toplevel"], {
        cwd: path.dirname(move.from),
        encoding: "utf8",
        timeout: 30_000,
    });
    if (root.status !== 0) {
        throw new Error(`Cannot locate the git move repository: ${root.stderr}`);
    }
    const cwd = root.stdout.trim();
    const canonical = (file: string) => path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
    const from = path.relative(cwd, canonical(move.from));
    const to = path.relative(cwd, canonical(move.to));
    const state = spawnSync("git", ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", from, to], {
        cwd,
        encoding: "utf8",
        timeout: 30_000,
    });
    if (state.status !== 0) {
        throw new Error(`Cannot record the index before moving ${move.from}: ${state.stderr || String(state.error)}`);
    }

    const indexBefore = state.stdout;
    const indexAfter = indexBefore.replace(`\t${from}\0`, () => `\t${to}\0`);
    manifest.gitMoves = [
        ...(manifest.gitMoves ?? []),
        {
            from: path.resolve(move.from),
            to: path.resolve(move.to),
            root: cwd,
            indexPaths: [from, to],
            indexBefore,
            indexAfter,
        },
    ];
    updateManifest(manifestPath, manifest);
};

/** The nearest folder of `dir` that exists: a move can empty its source folder, and git removes it then. */
const existingDir = (dir: string): string => {
    let current = dir;
    while (!fs.existsSync(current) && path.dirname(current) !== current) {
        current = path.dirname(current);
    }

    return current;
};

/**
 * Reset the index entries of every recorded `git mv` (`git reset -q -- <from> <to>`), so the rollback leaves
 * `git status` as it was before the sweep. Only the index changes; the files are the restore's job. A move that fails
 * to reset is reported in `failed`, and the restore goes on.
 */
const unstageGitMoves = ({
    moves,
    wanted,
    report,
    force,
    entries,
}: {
    moves: GitMove[];
    wanted: Set<string> | null;
    report: RollbackReport;
    force: boolean;
    entries: BackupManifestEntry[];
}): Set<string> => {
    const blocked = new Set<string>();
    for (const move of moves) {
        if (wanted !== null && !wanted.has(path.resolve(move.from)) && !wanted.has(path.resolve(move.to))) {
            continue;
        }

        const cwd = move.root ?? existingDir(path.dirname(move.from));
        const relativeFrom = move.indexPaths?.[0] ?? path.relative(cwd, move.from);
        const relativeTo = move.indexPaths?.[1] ?? path.relative(cwd, move.to);
        const options = { cwd, encoding: "utf8" as const, timeout: 30_000 };
        const index = spawnSync(
            "git",
            ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", relativeFrom, relativeTo],
            options
        );
        let changedFiles: boolean;
        try {
            changedFiles = entries
                .filter((entry) => entry.original === move.from || entry.original === move.to)
                .some(
                    (entry) =>
                        entry.hashAfter !== undefined &&
                        // A forced undo takes back what the verify command changed; a later edit still blocks the move.
                        !(force && entry.changedDuringVerify) &&
                        hashOf(entry.original) !== entry.hashAfter &&
                        (entry.stored !== null || fs.existsSync(entry.original))
                );
        } catch (err) {
            // A move path that cannot be read now (it became a folder) blocks this move only; the rest still restore.
            const error = err instanceof Error ? err.message : String(err);
            report.failed.push({ file: move.from, error: `could not inspect the git move to ${move.to}: ${error}` });
            blocked.add(move.from);
            blocked.add(move.to);
            continue;
        }

        if (
            index.status !== 0 ||
            (move.indexBefore !== undefined && index.stdout !== move.indexBefore && index.stdout !== move.indexAfter) ||
            (changedFiles && index.stdout !== move.indexBefore)
        ) {
            for (const file of [move.from, move.to]) {
                blocked.add(file);
                report.drifted.push(file);
            }
            console.error(`! SKIPPED git move with later index or file changes: ${move.from} -> ${move.to}`);
            continue;
        }

        if (move.indexBefore !== undefined && index.stdout === move.indexBefore) {
            continue;
        }

        if (move.indexBefore === undefined) {
            report.failed.push({
                file: move.from,
                error: "Legacy move has no recorded index ownership; refusing to reset later staged work",
            });
            blocked.add(move.from);
            blocked.add(move.to);
            continue;
        }

        const result = spawnSync(
            "git",
            ["--literal-pathspecs", "reset", "-q", "--", relativeFrom, relativeTo],
            options
        );
        if (result.status === 0) {
            console.log(`↩ unstaged the git move: ${move.from} -> ${move.to}`);
            continue;
        }

        const error = result.stderr?.trim() || String(result.error ?? `git exited ${result.status}`);
        report.failed.push({ file: move.from, error: `git reset of the move to ${move.to}: ${error}` });
        console.error(`✗ COULD NOT UNSTAGE the git move ${move.from} -> ${move.to}: ${error}`);
        blocked.add(move.from);
        blocked.add(move.to);
    }

    return blocked;
};

/**
 * Restore every file recorded in a backup dir's manifest byte-for-byte.
 * Files that did not exist at backup time are deleted if they exist now.
 *
 * A file that changed AFTER the sweep wrote it (someone edited it by hand, a
 * formatter ran, a later sweep touched it) is reported as drifted and SKIPPED —
 * restoring it would destroy work the backup never saw. Pass `force: true`
 * to restore those too. A recorded `git mv` is unstaged first (`recordGitMove`). A move whose index entry or
 * files changed after the sweep is reported as drifted and its two files are skipped even with `force: true`,
 * so later staged work is never reset.
 */
export const rollback = ({ backupDir, force = false, only }: RollbackParams): RollbackReport => {
    const manifestPath = path.join(backupDir, MANIFEST_NAME);
    if (!fs.existsSync(manifestPath)) {
        throw new Error(`No ${MANIFEST_NAME} in ${backupDir} — not a fable-replace backup dir`);
    }
    const manifest = parseJson(fs.readFileSync(manifestPath, "utf8")) as BackupManifest;
    const report: RollbackReport = { restored: [], drifted: [], failed: [] };
    const wanted = only === undefined ? null : new Set(only.map((file) => path.resolve(file)));
    // The index first: a rename staged with `git mv` would outlive the restored files as a staged rename.
    const blocked = unstageGitMoves({
        moves: manifest.gitMoves ?? [],
        wanted,
        report,
        force,
        entries: manifest.entries,
    });
    for (const entry of manifest.entries) {
        if (blocked.has(entry.original)) {
            continue;
        }

        if (wanted !== null && !wanted.has(path.resolve(entry.original))) {
            continue;
        }

        // Every entry is inspected AND restored inside its OWN guard. The obstruction that
        // broke the sweep (a read-only file, a full disk) usually blocks the restore of the
        // SAME file, and an uncaught throw here used to abandon every LATER entry with the
        // rejected sweep content still live, under an exit code that read as a routine
        // failure. The drift check reads the file too: a path that became unreadable, or a
        // directory, threw before the guard and stranded the rest the same way.
        try {
            if (
                entry.hashAfter !== undefined &&
                force &&
                fs.existsSync(entry.original) &&
                hashOf(entry.original) !== entry.hashAfter
            ) {
                // `force` still overwrites, but never silently. The content here is neither what
                // the sweep wrote nor the snapshot, so this file is not simply "drifted": a
                // hand-edited manifest pointing somewhere else looks exactly the same, and the
                // tool's own drift message invites the user to run `--force` next.
                console.error(`! FORCING over content this sweep never wrote: ${entry.original}`);
            }

            if (entry.hashAfter !== undefined && !force) {
                const now = hashOf(entry.original);
                if (now !== entry.hashAfter) {
                    // Already back at the snapshot (a previous rollback, or a hand revert) is
                    // not drift: nothing would be lost by restoring, and nothing needs doing.
                    const original = entry.stored === null ? null : hashOf(path.join(backupDir, entry.stored));
                    if (now === original) {
                        console.log(`· already at its original content: ${entry.original}`);
                        report.restored.push(entry.original);
                        continue;
                    }
                    report.drifted.push(entry.original);
                    const when = entry.changedDuringVerify
                        ? "changed while the verify command or the linked tests ran, by them or by somebody else"
                        : "changed since the sweep";
                    console.log(`! SKIPPED, ${when}: ${entry.original}`);
                    continue;
                }
            }

            if (entry.stored === null) {
                if (fs.existsSync(entry.original)) {
                    fs.rmSync(entry.original);
                    console.log(`↩ deleted (did not exist at backup time): ${entry.original}`);
                }
            } else {
                const stored = path.join(backupDir, entry.stored);
                if (fs.existsSync(entry.original) && hashOf(entry.original) === hashOf(stored)) {
                    // Byte-identical already: copying would only bump the mtime and wake
                    // every file watcher and incremental build cache for nothing.
                    console.log(`· already at its original content: ${entry.original}`);
                    report.restored.push(entry.original);
                    continue;
                }

                fs.mkdirSync(path.dirname(entry.original), { recursive: true });
                fs.copyFileSync(stored, entry.original);
                console.log(`↩ restored: ${entry.original}`);
            }
        } catch (err) {
            report.failed.push({ file: entry.original, error: String(err) });
            console.error(`✗ COULD NOT RESTORE, still holds the swept content: ${entry.original} — ${String(err)}`);
            continue;
        }

        report.restored.push(entry.original);
    }
    removeCreatedDirs(manifest.createdDirs ?? []);
    console.log(
        `Rollback complete: ${report.restored.length} restored, ${report.drifted.length} skipped as changed, ${report.failed.length} FAILED, from ${backupDir}`
    );
    if (report.drifted.length > 0) {
        console.log(
            `  re-run with rollback({ backupDir, force: true }) to overwrite the ${report.drifted.length} changed file(s) too.`
        );
    }
    if (report.failed.length > 0) {
        console.error(`🛑 ${report.failed.length} file(s) still hold the swept content and could NOT be restored:`);
        for (const f of report.failed) {
            console.error(`   ${f.file}`);
        }
        console.error(
            `   Fix the cause (permissions, disk space), then re-run the rollback: the backup at ${backupDir} is intact.`
        );
    }
    return report;
};

/**
 * Who a scratch folder is for. Each field wins over the environment: `harness` over `FABLE_REPLACE_HARNESS` and the
 * harness variables, `sessionId` over `FABLE_REPLACE_SESSION`, and `cwd` (default: this process's) names the project
 * of a harness session's folder.
 */
export interface ScratchContext {
    cwd?: string;
    sessionId?: string;
    harness?: Harness;
}

/** A variable's trimmed value, or undefined when it is unset or blank. */
const envValue = (name: string): string | undefined => {
    const value = process.env[name]?.trim();
    return value ? value : undefined;
};

let warnedHarness: string | undefined;

/** `FABLE_REPLACE_HARNESS` when it names a harness. Any other value is ignored, with one warning per value. */
const namedHarness = (): Harness | undefined => {
    const named = envValue("FABLE_REPLACE_HARNESS");
    const harness = HARNESS_IDS.find((id) => id === named);
    if (named !== undefined && harness === undefined && warnedHarness !== named) {
        warnedHarness = named;
        console.error(`! FABLE_REPLACE_HARNESS=${named} is not one of ${HARNESS_IDS.join(", ")}; it is ignored`);
    }

    return harness;
};

/**
 * The harness session this process edits for, or null when its harness or its session id is unknown. The harness:
 * `ctx.harness`, else `FABLE_REPLACE_HARNESS`, else the first harness whose session variable is set. The session:
 * `ctx.sessionId`, else `FABLE_REPLACE_SESSION`, else that harness's variable. `FABLE_REPLACE_SESSION` alone names no
 * harness, so it keeps the folder under the shared root.
 */
export const scratchHarnessSession = (ctx: ScratchContext = {}): { harness: Harness; sessionId: string } | null => {
    const harness =
        ctx.harness ??
        namedHarness() ??
        HARNESS_IDS.find((id) => envValue(HARNESS_FACTS[id].sessionEnvKey) !== undefined);
    if (harness === undefined) {
        return null;
    }

    const sessionId =
        ctx.sessionId?.trim() || envValue("FABLE_REPLACE_SESSION") || envValue(HARNESS_FACTS[harness].sessionEnvKey);
    return sessionId ? { harness, sessionId } : null;
};

/**
 * The shared root: it holds a session's folder when no harness session is known, and `all-sessions` sweeps it.
 * `FABLE_REPLACE_SCRATCH_ROOT` replaces it. The context does not change it; it is accepted so every scratch function
 * takes the same one.
 */
export const scratchRoot = (_ctx?: ScratchContext): string => {
    const named = envValue("FABLE_REPLACE_SCRATCH_ROOT");
    return named === undefined ? path.join(os.tmpdir(), "fable-replace") : path.resolve(named);
};

const SESSION_KEY_UNSAFE = /[^A-Za-z0-9._-]/g;
const SESSION_KEY_MAX = 80;
/** A key used as is: safe characters only, no leading dot, short enough. It can never contain the `~` below. */
const SESSION_KEY_VERBATIM = new RegExp(`^(?!\\.)[A-Za-z0-9._-]{1,${SESSION_KEY_MAX}}$`);
const SESSION_KEY_PREFIX_MAX = 48;

/**
 * The session this process edits for, as a folder name under the shared root. A worker inherits its lead's TMPDIR,
 * so every session on the machine shares one root; the per-session folder keeps one session's prune away from another
 * session's undo trail (2026-10-27: a worker's ordinary edit pruned 50 directories under the shared root).
 * `ctx.sessionId` or `FABLE_REPLACE_SESSION` names it outright; else the harness session id; else the parent process,
 * which is the agent for a CLI run.
 */
export const scratchSessionKey = (ctx: ScratchContext = {}): string => {
    const named =
        ctx.sessionId?.trim() ||
        process.env.FABLE_REPLACE_SESSION ||
        scratchHarnessSession(ctx)?.sessionId ||
        process.env.GROK_SESSION_ID;
    const key = named && named.trim().length > 0 ? named.trim() : `ppid-${process.ppid}`;
    if (SESSION_KEY_VERBATIM.test(key)) {
        return key;
    }

    // Any other key gets a readable prefix plus a digest of the whole id, joined by `~`, which no verbatim key holds.
    // So "lead/worker" never shares a folder with "lead_worker", nor two long ids with the same first 80 characters.
    // A leading dot goes too: "." or ".." would name the root or the temp dir itself as the session folder.
    const prefix = key.replace(SESSION_KEY_UNSAFE, "_").replace(/^\./, "_").slice(0, SESSION_KEY_PREFIX_MAX);
    const digest = createHash("sha256").update(key).digest("hex").slice(0, 16);
    return `${prefix}~${digest}`;
};

const projects = new Map<string, string>();

/** The project a harness session's folder is named after: one `git rev-parse` per folder per process. */
const projectFor = (cwd: string): string => {
    const dir = path.resolve(cwd);
    const known = projects.get(dir);
    if (known !== undefined) {
        return known;
    }

    const project = projectOf(dir);
    projects.set(dir, project);
    return project;
};

/**
 * The project of this session's scratch folder when `cwd` already lies in it (`/tmp/cc/<project>/<session>/...`), so a
 * run on a fixture or a worktree under the session's own folder keeps its backups there, where `tools rm` cleans them
 * with the session, instead of a folder named after the fixture; undefined anywhere else.
 */
const scratchProjectAround = (cwd: string, session: { harness: Harness; sessionId: string }): string | undefined => {
    const own = sessionScratchPath({ ...session, project: "unknown-project" });
    const agentDir = path.dirname(path.dirname(own));
    if (!fs.existsSync(agentDir)) {
        return undefined;
    }

    // macOS reaches /tmp through /private/tmp, so both sides are compared as real paths.
    let relative: string;
    try {
        relative = path.relative(fs.realpathSync(agentDir), fs.realpathSync(cwd));
    } catch {
        // A cwd that is gone is no folder of this session: the project is then named from its path.
        return undefined;
    }

    const [project, sessionDir] = relative.split(path.sep);
    return project && project !== ".." && !path.isAbsolute(project) && sessionDir === path.basename(own)
        ? project
        : undefined;
};

/**
 * This session's own folder: the only place an ordinary run writes or prunes. With `FABLE_REPLACE_SCRATCH_ROOT` set,
 * `<that root>/<key>`. Else, with a harness session known, `/tmp/<agent dir>/<project>/<session>/fable-replace`, inside
 * the session's scratch folder that `tools rm` cleans with the session (`hooks/session-scratch.ts`); `<project>` is the
 * one of that folder when the cwd already lies in it, else the main checkout folder of the cwd. Else
 * `<tmp>/fable-replace/<key>`.
 */
export const sessionScratchRoot = (ctx: ScratchContext = {}): string => {
    const session = envValue("FABLE_REPLACE_SCRATCH_ROOT") === undefined ? scratchHarnessSession(ctx) : null;
    if (session === null) {
        return path.join(scratchRoot(ctx), scratchSessionKey(ctx));
    }

    const cwd = ctx.cwd ?? process.cwd();
    const project = scratchProjectAround(cwd, session) ?? projectFor(cwd);
    return path.join(sessionScratchPath({ ...session, project }), "fable-replace");
};

/**
 * A collision-proof scratch directory in this session's folder (`sessionScratchRoot`).
 *
 * /tmp is shared machine-wide. Two agents running similar sweeps in parallel both
 * reached for `/tmp/sweep-dry.log` and one silently overwrote the other's evidence,
 * so a log read back from disk described a different sweep entirely. Never hard-code
 * a generic /tmp path for a backupDir or a log.
 */
export const scratchDir = (label: string, ctx: ScratchContext = {}): string => {
    const root = sessionScratchRoot(ctx);
    fs.mkdirSync(root, { recursive: true });
    // mkdtemp, not a timestamp: two calls in the same millisecond must not collide.
    return fs.mkdtempSync(path.join(root, `${label}-${process.pid}-`));
};

/**
 * Remove `dir` when it is empty: a scratch folder a run made for its backup and never backed a file up into. rmdir
 * refuses a folder that holds anything, so no backup is lost here.
 */
export const removeEmptyDir = (dir: string | undefined): void => {
    if (dir === undefined) {
        return;
    }

    try {
        fs.rmdirSync(dir);
    } catch {
        // Not empty (a backup is in it), or gone already: keep what is there.
    }
};

/** Longer than any session's need for its undo trail, shorter than a typical uptime, so it fires. */
export const PRUNE_TTL_MS = 12 * 60 * 60 * 1000;
const PRUNE_MAX_REMOVALS = 50;
/** The layout before the single root: dirs directly under the temp dir, swept by the same gate. */
const LEGACY_PREFIX = "fable-replace-";

/**
 * Only a dir this tool created AND finished writing (it holds the manifest), or an empty
 * one. A name pattern could match someone else's dir; a manifest cannot. That is also
 * what protects scratch dirs without one, such as a selftest's own.
 */
const isPrunable = (dir: string): boolean => {
    try {
        const entries = fs.readdirSync(dir);
        return entries.length === 0 || entries.includes(MANIFEST_NAME);
    } catch {
        // Vanished between the listing and this read: another prune got it first.
        return false;
    }
};

const dirBytes = (dir: string): number => {
    let bytes = 0;
    try {
        for (const name of fs.readdirSync(dir)) {
            try {
                const stat = fs.statSync(path.join(dir, name));
                if (stat.isFile()) {
                    bytes += stat.size;
                }
            } catch {
                // A file removed under us costs nothing to skip.
            }
        }
    } catch {
        // The dir itself vanished: nothing to count.
    }
    return bytes;
};

/** A real directory, not a link to one: a sweep never lists or deletes through a symlink. */
const isRealDir = (dir: string): boolean => {
    try {
        return fs.lstatSync(dir).isDirectory();
    } catch {
        return false;
    }
};

const realpathOrNull = (dir: string): string | null => {
    try {
        return fs.realpathSync(dir);
    } catch {
        return null;
    }
};

/** `target` lies strictly inside `boundary`, both read as written. */
const isStrictlyInside = (boundary: string, target: string): boolean => {
    const rel = path.relative(boundary, target);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/** The resolved `dir` lies strictly inside the resolved `boundary`, so no link on its path leads out of it. */
const staysInside = (dir: string, boundary: string | null): boolean => {
    const real = realpathOrNull(dir);
    if (boundary === null || real === null) {
        return false;
    }

    return isStrictlyInside(boundary, real);
};

/** Real directories only: a symlink is never listed, so a prune never descends through one or deletes behind it. */
const listDirs = (dir: string, filter: (name: string) => boolean): string[] => {
    try {
        return fs
            .readdirSync(dir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && filter(entry.name))
            .map((entry) => path.join(dir, entry.name));
    } catch (err) {
        if ((err as { code?: string }).code === "ENOENT") {
            return [];
        }

        throw err;
    }
};

/**
 * Remove stale scratch dirs. Age-only (never count- or size-based, so a live run's young
 * dir is safe and two prunes at once are benign), manifest-gated, capped per run, and the
 * dirs in `keep` are never touched. An ordinary run sweeps this session's own folder
 * (`sessionScratchRoot(scratch)`), never through a link. `all-sessions` sweeps the shared
 * root (`scratchRoot`: `FABLE_REPLACE_SCRATCH_ROOT`, else `os.tmpdir()`, so TMPDIR decides),
 * the legacy `fable-replace-*` entries directly under the temp dir, and this session's own
 * folder when it lies outside that root. Another harness session's folder under
 * /tmp/<agent dir> is never swept: `tools rm` cleans it with its session.
 *
 * On a machine that reboots often this rarely fires: a reboot empties the temp folder
 * first. It pays off on machines that stay up for weeks.
 */
export const pruneScratch = ({
    ttlMs = PRUNE_TTL_MS,
    maxRemovals = PRUNE_MAX_REMOVALS,
    keep = [],
    now = Date.now(),
    scope = "session",
    scratch = {},
}: PruneParams & { scratch?: ScratchContext } = {}): PruneReport => {
    // One shared root only: the one THIS process writes to. A launchd job with no TMPDIR has
    // os.tmpdir() === /tmp and prunes /tmp itself. Sweeping /tmp from every process as well
    // made a TMPDIR-redirected run (the selftest, a sandbox) delete backups it never wrote.
    // An ordinary run sweeps only its own session's folder; the whole shared root (every
    // session's folder, plus the layouts before sessions) needs `all-sessions`.
    const temp = os.tmpdir();
    const root = scratchRoot(scratch);
    const sessionRoot = sessionScratchRoot(scratch);
    // Each candidate carries the folder it must resolve inside. A symlinked session folder is never listed, and a
    // candidate whose real path leaves its boundary (a link anywhere above it) is refused, so a sweep cannot reach
    // a link's target and delete what lives there.
    const noLinkedAncestors = (dir: string): boolean => {
        let current = path.resolve(dir);
        const tmpRoot = path.resolve(os.tmpdir());
        while (
            path.dirname(current) !== current &&
            current !== tmpRoot &&
            current !== "/tmp" &&
            current !== "/private/tmp" &&
            current !== "/var"
        ) {
            try {
                if (fs.lstatSync(current).isSymbolicLink()) {
                    return false;
                }
            } catch {
                return false;
            }
            current = path.dirname(current);
        }

        return true;
    };
    // The shared root gets the same check: a link above it would move the whole sweep into the link's target.
    const realRoot = noLinkedAncestors(root) ? realpathOrNull(root) : null;
    const inRoot = (dir: string) => ({ dir, boundary: realRoot });
    const realSession = isRealDir(sessionRoot) && noLinkedAncestors(sessionRoot) ? realpathOrNull(sessionRoot) : null;
    const ownSession = () =>
        realSession === null ? [] : listDirs(sessionRoot, () => true).map((dir) => ({ dir, boundary: realSession }));
    // A harness session's folder lies under /tmp/<agent dir>, outside the shared root.
    const sessionOutsideRoot = !isStrictlyInside(root, sessionRoot);
    const candidates =
        scope === "session"
            ? ownSession()
            : [
                  ...listDirs(root, () => true)
                      .filter(isRealDir)
                      .flatMap((dir) => [dir, ...listDirs(dir, () => true)])
                      .map(inRoot),
                  ...(sessionOutsideRoot ? ownSession() : []),
                  ...listDirs(temp, (name) => name.startsWith(LEGACY_PREFIX)).map((dir) => ({
                      dir,
                      boundary: realpathOrNull(temp),
                  })),
              ];

    const keepSet = new Set(keep.map((dir) => path.resolve(dir)));
    const report: PruneReport = {
        scanned: candidates.length,
        removed: 0,
        bytes: 0,
        roots: scope === "session" ? [sessionRoot] : sessionOutsideRoot ? [root, sessionRoot] : [root],
    };
    for (const { dir, boundary } of candidates) {
        if (report.removed >= maxRemovals) {
            break;
        }

        if (keepSet.has(path.resolve(dir))) {
            continue;
        }

        let stat: fs.Stats;
        try {
            // lstat, not stat: a symlink is not a directory here, so it is neither aged by its target nor removed.
            stat = fs.lstatSync(dir);
        } catch {
            // Gone already: a concurrent prune or the OS sweep.
            continue;
        }
        if (!stat.isDirectory() || !staysInside(dir, boundary) || now - stat.mtimeMs < ttlMs || !isPrunable(dir)) {
            continue;
        }

        const bytes = dirBytes(dir);
        try {
            fs.rmSync(dir, { recursive: true, force: true });
        } catch {
            // Refused by the filesystem: leave it, the next run tries again.
            continue;
        }

        report.removed += 1;
        report.bytes += bytes;
    }

    return report;
};
