import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { mapPool, untilAborted } from "@genesiscz/utils/async";
import {
    claimChildFolder,
    claimPrivateFolder,
    freeDestination,
    gitWorktreeMove,
    moveAsideRoot,
    sameVolume,
} from "@genesiscz/utils/fs/move-aside";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { escapeShellArg } from "@genesiscz/utils/string";
import { type DetectedBase, detectBase } from "./base-detect";
import { createGit } from "./core";
import { type CollectContext, collectRefReport } from "./merged/collect";
import type { How, Verdict } from "./merged/verdict";
import { loadRepoConfig } from "./repo-config";

const log = logger.child({ component: "hub/worktrees" });

/** A session touched within this many minutes still counts as using its folder. */
export const DEFAULT_LIVE_MINUTES = 30;
const SAMPLE = 8;
/** Four repositories at a time, four worktrees each: at most 16 git processes (175 worktrees in 6.7 s). */
const REPO_CONCURRENCY = 4;
const ENTRY_CONCURRENCY = 4;
const WORKTREE_REMOVE_TIMEOUT_MS = 120_000;
/** A local git read of one checkout (status-like): bounded like the hub's checkout reads, so one stuck repo cannot hold a scan for 60 s. */
const GIT_READ_TIMEOUT_MS = 10_000;

export type BlockerKind =
    | "unmerged"
    | "verdict-error"
    | "status-error"
    | "changed"
    | "untracked"
    | "stash"
    | "process"
    | "session"
    | "locked"
    | "missing"
    | "recent";

export interface Blocker {
    kind: BlockerKind;
    /** One sentence for the row and the refusal. */
    text: string;
}

export interface LiveProcess {
    pid: number;
    name: string;
}

export interface LiveSession {
    provider: string;
    sessionId: string;
    title: string | null;
    /** Epoch ms of the session file's last write. */
    mtime: number;
}

/** Everything the "is it safe to remove" rules read about one linked worktree. */
export interface WorktreeFacts {
    path: string;
    /** The main checkout of its repository. */
    repoRoot: string;
    repo: string;
    branch: string | null;
    head: string;
    /** The folder exists on disk. */
    present: boolean;
    locked: string | null;
    prunable: string | null;
    /** `tools git merged` verdict against `base`; null when it could not be computed. */
    verdict: Verdict | null;
    how: How | null;
    verdictError: string | null;
    /** `git status` failed: nothing is known about uncommitted work. */
    statusError: string | null;
    base: string | null;
    /** Tracked changes (staged or not), and the first few paths. */
    changedCount: number;
    changed: string[];
    untrackedCount: number;
    untracked: string[];
    /** Ignored top-level entries `git worktree remove` deletes with the folder (node_modules/, .env). */
    ignored: string[];
    /** Stash entries made on this branch, or on this worktree's detached HEAD. */
    stashes: string[];
    /** `git stash list` failed, so no stash can be ruled out (absent: it ran). */
    stashError?: string | null;
    processes: LiveProcess[];
    sessions: LiveSession[];
    /** The agent sessions could not be read, so no session can be ruled out. */
    sessionsError: string | null;
    processesError?: string;
    /** Epoch ms of the HEAD commit. */
    lastCommitAt: number | null;
    /** Epoch ms of the newest of: the HEAD commit, the worktree's reflog, its index. */
    lastActivityAt: number | null;
}

export interface WorktreeCleanupRow extends WorktreeFacts {
    removable: boolean;
    blockers: Blocker[];
}

export interface WorktreeCleanupReport {
    rows: WorktreeCleanupRow[];
    /** The base each repository was judged against. */
    bases: Array<{ repoRoot: string; base: string; source: string; detail: string }>;
    warnings: string[];
    elapsedMs: number;
}

function plural(count: number, one: string, many: string): string {
    return `${count} ${count === 1 ? one : many}`;
}

function sample(items: string[]): string {
    const shown = items.slice(0, 3).join(", ");
    return items.length > 3 ? `${shown}, …` : shown;
}

/**
 * The removal rules, as data. A linked worktree is removable only when its branch is in the base
 * (merged by any route, or never had commits), nothing in it is uncommitted or untracked, no stash
 * names it, nothing runs in it, no agent session wrote in it recently, and git has it unlocked and
 * on disk. Ignored files never block: `git worktree remove` deletes them, and the confirmation
 * lists them. With `olderThanDays`, a worktree whose last activity is newer than that also stays.
 */
export function cleanupBlockers(facts: WorktreeFacts, rules: AgeRule = {}): Blocker[] {
    const blockers: Blocker[] = [];

    if (facts.prunable || !facts.present) {
        blockers.push({ kind: "missing", text: "The folder is gone; `git worktree prune` clears the entry" });
    }

    if (facts.verdict === null) {
        blockers.push({ kind: "verdict-error", text: `Merge state unknown: ${facts.verdictError ?? "no verdict"}` });
    } else if (facts.verdict !== "MERGED" && facts.verdict !== "EMPTY") {
        const why = facts.verdict === "STALE" ? "stale, not merged" : "not merged";
        const what = facts.branch === null ? `Detached HEAD ${facts.head.slice(0, 9)} is` : "The branch is";
        blockers.push({ kind: "unmerged", text: `${what} ${why} into ${facts.base ?? "the base"}` });
    }

    if (facts.statusError) {
        blockers.push({ kind: "status-error", text: `Uncommitted work unknown: ${facts.statusError}` });
    }

    if (facts.changedCount > 0) {
        blockers.push({
            kind: "changed",
            text: `${plural(facts.changedCount, "uncommitted change", "uncommitted changes")}: ${sample(facts.changed)}`,
        });
    }

    if (facts.untrackedCount > 0) {
        blockers.push({
            kind: "untracked",
            text: `${plural(facts.untrackedCount, "untracked entry", "untracked entries")}: ${sample(facts.untracked)}`,
        });
    }

    if (facts.stashes.length > 0) {
        blockers.push({ kind: "stash", text: `A stash names it: ${sample(facts.stashes)}` });
    } else if (facts.stashError) {
        blockers.push({ kind: "stash", text: `Stashes unknown, none can be ruled out: ${facts.stashError}` });
    }

    blockers.push(...worktreeUseBlockers(facts));

    const recent = recentBlocker(facts, rules);

    if (recent) {
        blockers.push(recent);
    }

    return blockers;
}

type WorktreeUse = Pick<WorktreeFacts, "locked" | "processes" | "sessions" | "sessionsError" | "processesError">;

export function worktreeUseBlockers(facts: WorktreeUse): Blocker[] {
    const blockers: Blocker[] = [];
    if (facts.locked !== null) {
        blockers.push({
            kind: "locked",
            // "Locked:" is a contract: GenesisClaude's build-purge lifts a stale lock by this prefix.
            text: `Locked: ${facts.locked || "no reason given"}`,
        });
    }
    if (facts.processesError) {
        blockers.push({ kind: "process", text: facts.processesError });
    }
    if (facts.processes.length > 0) {
        const names = facts.processes.map((p) => `${p.name} (${p.pid})`);
        blockers.push({ kind: "process", text: `Running in it: ${sample(names)}` });
    }

    if (facts.sessions.length > 0) {
        const names = facts.sessions.map((s) => `${s.provider} ${s.title ?? s.sessionId.slice(0, 8)}`);
        blockers.push({ kind: "session", text: `A recent agent session works here: ${sample(names)}` });
    } else if (facts.sessionsError) {
        blockers.push({
            kind: "session",
            text: `Agent sessions unreadable, none can be ruled out: ${facts.sessionsError}`,
        });
    }

    return blockers;
}

export function worktreeUse(path: string, paths: string[], live: LiveUsers): Omit<WorktreeUse, "locked"> {
    return groupWorktreeUsers(paths, live)(path);
}

/** Map.groupBy is ES2024: the dashboard programs that load this file target an older lib. */
function groupByKey<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
    const groups = new Map<K, T[]>();
    for (const item of items) {
        const key = keyOf(item);
        const group = groups.get(key);
        if (group) {
            group.push(item);
        } else {
            groups.set(key, [item]);
        }
    }

    return groups;
}

function groupWorktreeUsers(paths: string[], live: LiveUsers): (path: string) => Omit<WorktreeUse, "locked"> {
    const processes = groupByKey(live.processes, (process) => ownerOf(process.cwd, paths));
    const sessions = groupByKey(live.sessions, (session) => ownerOf(session.cwd, paths));
    return (path) => ({
        processes: (processes.get(path) ?? []).map(({ pid, name }) => ({ pid, name })),
        sessions: (sessions.get(path) ?? []).map(({ cwd: _cwd, ...session }) => session),
        sessionsError: live.sessionsError,
        ...(live.processesError ? { processesError: live.processesError } : {}),
    });
}

/** `--older-than <days>`: only worktrees idle at least this long count as removable. */
export interface AgeRule {
    olderThanDays?: number;
    /** Epoch ms; tests pin it. */
    now?: number;
}

const DAY_MS = 86_400_000;

function recentBlocker(facts: WorktreeFacts, { olderThanDays = 0, now = Date.now() }: AgeRule): Blocker | null {
    if (olderThanDays <= 0) {
        return null;
    }

    const last = facts.lastActivityAt ?? facts.lastCommitAt;

    if (last === null) {
        return { kind: "recent", text: `Its age is unknown, so it cannot be shown older than ${olderThanDays} days` };
    }

    const days = (now - last) / DAY_MS;

    if (days >= olderThanDays) {
        return null;
    }

    const shown = days < 1 ? `${Math.max(0, Math.round(days * 24))} h` : `${Math.floor(days)} days`;
    return { kind: "recent", text: `Last activity ${shown} ago, newer than the ${olderThanDays}-day threshold` };
}

export function toRow(facts: WorktreeFacts, rules: AgeRule = {}): WorktreeCleanupRow {
    const blockers = cleanupBlockers(facts, rules);
    return { ...facts, removable: blockers.length === 0, blockers };
}

// ---------------------------------------------------------------------------
// Live users: processes and recent agent sessions whose folder is inside a worktree

export interface LiveUsers {
    processes: Array<{ pid: number; name: string; cwd: string }>;
    sessions: Array<LiveSession & { cwd: string }>;
    sessionsError: string | null;
    processesError?: string;
}

/**
 * The canonical path, the way git prints worktree paths. A folder that is gone keeps its name under
 * its nearest existing parent's real path: `/tmp/x/gone` must still match git's `/private/tmp/x/gone`.
 */
export function canonicalWorktreePath(path: string): string {
    const absolute = resolve(path);

    try {
        return realpathSync(absolute);
    } catch (err) {
        const parent = dirname(absolute);

        if (parent === absolute) {
            return absolute;
        }

        log.debug({ err, path }, "realpath failed, resolving the nearest existing parent");
        return join(canonicalWorktreePath(parent), basename(absolute));
    }
}

function inside(child: string, parent: string): boolean {
    const rel = relative(parent, child);
    return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

/** The deepest worktree containing `cwd`: a worktree nested in another owns its own users. */
export function ownerOf(cwd: string, worktreePaths: string[]): string | null {
    let best: string | null = null;

    for (const path of worktreePaths) {
        if (inside(cwd, path) && (best === null || path.length > best.length)) {
            best = path;
        }
    }

    return best;
}

async function readRecentSessions(cutoff: number, signal: AbortSignal): Promise<LiveUsers["sessions"]> {
    const sessions: LiveUsers["sessions"] = [];
    // Read native metadata directly. Even a backup dry run must see newly started sessions without writing an index.
    const { resolveHistoryProvider } = await import("@genesiscz/utils/agent-sessions/provider");
    const { ACCOUNT_PROVIDER_ALIASES } = await import("@genesiscz/utils/ai/providers/alias-list");
    for (const provider of ACCOUNT_PROVIDER_ALIASES) {
        const { reader } = resolveHistoryProvider(provider);
        signal.throwIfAborted();
        const found = await reader.discover(reader.roots(), { excludeAgents: true, mtimeFrom: cutoff, signal });
        const problem = found.issues.find((issue) => issue.code !== "root-missing");
        if (problem) {
            throw new Error(problem.message);
        }
        for (const source of found.sources) {
            signal.throwIfAborted();
            const mtime = statSync(source.filePath).mtimeMs;
            if (mtime < cutoff) {
                continue;
            }
            const { metadata, complete, issues } = await reader.readMetadata(source, { signal });
            if (!complete || !metadata?.cwd) {
                throw new Error(issues[0]?.message ?? `Cannot determine the working folder of ${source.filePath}`);
            }
            sessions.push({
                provider,
                sessionId: metadata.nativeId,
                title: metadata.customTitle ?? metadata.summary ?? null,
                cwd: metadata.cwd,
                mtime,
            });
        }
    }
    return sessions;
}

/**
 * One read of the kernel's process table (no `ps`; one where the kernel reader does not work), then libproc for each
 * cwd (microseconds each), plus the agent sessions of the last hour. Another user's process has no command line
 * here, only its name, and no readable cwd either way.
 */
export async function readLiveUsers({
    liveMinutes,
    includeOwnLineage = false,
    readSessions = readRecentSessions,
}: {
    liveMinutes: number;
    includeOwnLineage?: boolean;
    readSessions?: (cutoff: number, signal: AbortSignal) => Promise<LiveUsers["sessions"]>;
}): Promise<LiveUsers> {
    const [{ batchCwd, ownLineage }, { listProcesses }] = await Promise.all([
        import("@genesiscz/utils/process/cwd"),
        import("@genesiscz/utils/process/processes"),
    ]);
    const own = includeOwnLineage ? new Set<number>() : ownLineage(32);
    const rows = listProcesses({ commands: false });
    const cwds = batchCwd(rows.map((row) => row.pid));
    const processes: LiveUsers["processes"] = [];
    for (const row of rows) {
        const cwd = cwds.get(row.pid);
        if (cwd && cwd !== "/" && !own.has(row.pid)) {
            processes.push({ pid: row.pid, name: row.name, cwd });
        }
    }

    const cutoff = Date.now() - liveMinutes * 60_000;
    let sessions: LiveUsers["sessions"] = [];
    let sessionsError: string | null = null;
    try {
        const signal = AbortSignal.timeout(GIT_READ_TIMEOUT_MS);
        sessions = (await untilAborted(readSessions(cutoff, signal), signal))
            .filter((row) => row.mtime >= cutoff && row.cwd)
            .map(({ provider, sessionId, title, mtime, cwd }) => ({
                provider,
                sessionId,
                title,
                mtime,
                cwd: canonicalWorktreePath(cwd),
            }));
    } catch (err) {
        log.warn({ err }, "agent sessions unreadable; every row stays blocked on the session rule");
        sessionsError = err instanceof Error ? err.message : String(err);
    }

    log.debug({ processes: processes.length, sessions: sessions.length, liveMinutes }, "live users read");
    return {
        processes,
        sessions,
        sessionsError,
        ...(cwds.has(process.pid) ? {} : { processesError: "Process working directories could not be read." }),
    };
}

// ---------------------------------------------------------------------------
// Per-repository facts

interface StashEntry {
    ref: string;
    firstParent: string;
    branch: string | null;
}

/** `On <branch>: msg` (git stash push -m) or `WIP on <branch>: <sha> <subject>`. */
export function stashBranch(subject: string): string | null {
    const match = /^(?:WIP on|On) (.+?): /.exec(subject);

    if (!match || match[1] === "(no branch)") {
        return null;
    }

    return match[1];
}

export function parseStashList(stdout: string): StashEntry[] {
    const entries: StashEntry[] = [];

    for (const line of stdout.split("\n")) {
        if (!line) {
            continue;
        }

        const [ref, parents, subject] = line.split("\0");
        entries.push({ ref, firstParent: (parents ?? "").split(" ")[0] ?? "", branch: stashBranch(subject ?? "") });
    }

    return entries;
}

/** A branch's own stashes; a detached worktree owns only detached-HEAD stashes made on its commit. */
export function stashesFor(stashes: StashEntry[], branch: string | null, head: string): string[] {
    return stashes
        .filter((s) => (branch !== null ? s.branch === branch : s.branch === null && s.firstParent === head))
        .map((s) => s.ref);
}

/** The worktree's own git dir, from its `.git` file. */
function worktreeGitDir(path: string): string | null {
    try {
        const text = readFileSync(`${path}/.git`, "utf8");
        const match = /^gitdir: (.+)$/m.exec(text);

        if (!match) {
            return null;
        }

        return isAbsolute(match[1]) ? match[1] : resolve(path, match[1]);
    } catch (err) {
        log.debug({ err, path }, "no readable .git file");
        return null;
    }
}

function mtimeMs(path: string): number | null {
    try {
        return statSync(path).mtimeMs;
    } catch (err) {
        log.debug({ err, path }, "no mtime");
        return null;
    }
}

interface StatusFacts {
    changed: string[];
    untracked: string[];
}

/** Tracked changes and untracked entries (folders collapsed); the status takes no optional locks. */
async function statusFacts(path: string): Promise<StatusFacts> {
    const { entries } = await createGit({ cwd: path }).status({
        cwd: path,
        untracked: "normal",
        timeout: GIT_READ_TIMEOUT_MS,
    });
    const untracked = entries.filter((e) => e.index === "?").map((e) => e.path);
    const changed = entries.filter((e) => e.index !== "?" && e.index !== "!").map((e) => e.path);
    return { changed, untracked };
}

/**
 * Ignored entries at the top of the worktree (node_modules, .env, dist): `git worktree remove`
 * deletes them without asking, so the confirmation names them. One `check-ignore` over the
 * top-level names; a full `status --ignored` walk cost 1.4 s per worktree (93 s for 68).
 */
async function ignoredTopLevel(path: string): Promise<string[]> {
    const names = readdirSync(path).filter((name) => name !== ".git");

    if (names.length === 0) {
        return [];
    }

    const res = await createGit({ cwd: path }).executor.exec(["check-ignore", "--", ...names], {
        cwd: path,
        timeout: GIT_READ_TIMEOUT_MS,
    });

    // Exit 1 with no output means "nothing ignored"; anything on stderr is a real failure.
    if (!res.success && (res.exitCode !== 1 || res.stderr.trim() || res.stdout.trim())) {
        throw new Error(`git check-ignore failed in ${path} (exit ${res.exitCode}): ${res.stderr.trim()}`);
    }

    return res.stdout.split("\n").filter(Boolean).sort();
}

async function commitEpochs(repoRoot: string, heads: string[]): Promise<Map<string, number>> {
    const epochs = new Map<string, number>();
    const unique = [...new Set(heads.filter(Boolean))];

    if (unique.length === 0) {
        return epochs;
    }

    const res = await createGit({ cwd: repoRoot }).executor.exec(["show", "-s", "--format=%H %ct", ...unique], {
        timeout: GIT_READ_TIMEOUT_MS,
    });

    if (!res.success) {
        log.debug({ repoRoot, stderr: res.stderr }, "commit dates unreadable");
        return epochs;
    }

    for (const line of res.stdout.split("\n")) {
        const [sha, ct] = line.trim().split(" ");

        if (sha && ct) {
            epochs.set(sha, Number(ct) * 1000);
        }
    }

    return epochs;
}

export interface ScanOptions {
    /** Any folder inside each repository; several worktrees of one repository count once. */
    repos: string[];
    liveMinutes?: number;
    /** Judge every repository against this ref instead of its detected base. */
    base?: string;
    /** Only these worktree paths (the re-check before a removal). */
    only?: string[];
    /** Tests inject the live users; production reads them. */
    live?: LiveUsers;
    readSessions?: Parameters<typeof readLiveUsers>[0]["readSessions"];
    /** A worktree active more recently than this many days stays (blocker `recent`); 0 or absent: off. */
    olderThanDays?: number;
    /** Epoch ms for the age rule; tests pin it. */
    now?: number;
}

interface RepoScan {
    repoRoot: string;
    base: DetectedBase | null;
    facts: WorktreeFacts[];
    warnings: string[];
}

async function scanRepo({
    repoRoot,
    live,
    base: baseFlag,
    only,
}: {
    repoRoot: string;
    live: LiveUsers;
    base?: string;
    only?: Set<string>;
}): Promise<RepoScan> {
    const git = createGit({ cwd: repoRoot });
    const warnings: string[] = [];
    const all = await git.worktrees();
    const checkouts = all.map((entry) => ({ entry, path: canonicalWorktreePath(entry.path) }));
    const entries = checkouts.filter(({ entry, path }) => !entry.isMain && !entry.isBare && (!only || only.has(path)));

    if (entries.length === 0) {
        return { repoRoot, base: null, facts: [], warnings };
    }

    let base: DetectedBase | null = null;
    let baseError = "no base branch";

    try {
        const loaded = await loadRepoConfig(repoRoot);
        base = await detectBase({ cwd: repoRoot, flag: baseFlag, config: loaded.config });
    } catch (err) {
        baseError = `no base branch (${err instanceof Error ? err.message : String(err)})`;
        warnings.push(`${repoRoot}: ${baseError}`);
    }

    const stashRes = await git.executor.exec(["stash", "list", "--format=%gd%x00%P%x00%gs"], {
        timeout: GIT_READ_TIMEOUT_MS,
    });
    const stashes = stashRes.success ? parseStashList(stashRes.stdout) : [];
    const stashError = stashRes.success ? null : stashRes.stderr.trim() || "git stash list failed";
    const epochs = await commitEpochs(
        repoRoot,
        entries.map(({ entry }) => entry.head)
    );
    const ctx: CollectContext | null = base
        ? {
              repoRoot,
              // Empty on purpose: the verdict skips its own status call, statusFacts runs the one we need.
              worktrees: [],
              base,
              driver: null,
              wantPr: false,
              staleDays: 30,
              nowEpoch: Math.floor(Date.now() / 1000),
          }
        : null;
    const repo = basename(canonicalWorktreePath(repoRoot));

    const usersAt = groupWorktreeUsers(
        checkouts.map(({ path }) => path),
        live
    );
    const results = await mapPool({
        items: entries,
        jobs: ENTRY_CONCURRENCY,
        task: async ({ entry, path }): Promise<WorktreeFacts> => {
            const present = existsSync(path);
            let verdict: Verdict | null = null;
            let how: How | null = null;
            let verdictError: string | null = base ? null : baseError;

            if (ctx) {
                try {
                    const report = await collectRefReport(ctx, entry.branch ?? entry.head);
                    verdict = report.verdict;
                    how = report.how;
                } catch (err) {
                    verdictError = err instanceof Error ? err.message : String(err);
                }
            }

            let status: StatusFacts = { changed: [], untracked: [] };
            let statusError: string | null = null;
            let ignored: string[] = [];
            // An unmerged branch stays whatever its tree holds, and the status walk is the scan's
            // cost (175 worktrees: 18 s with it on every row).
            const merged = verdict === "MERGED" || verdict === "EMPTY";

            if (present && merged) {
                try {
                    status = await statusFacts(path);
                    ignored = await ignoredTopLevel(path);
                } catch (err) {
                    statusError = err instanceof Error ? err.message : String(err);
                }
            }

            const gitDir = present ? worktreeGitDir(path) : null;
            const commitAt = epochs.get(entry.head) ?? null;
            const activity = [
                commitAt,
                gitDir ? mtimeMs(`${gitDir}/logs/HEAD`) : null,
                gitDir ? mtimeMs(`${gitDir}/index`) : null,
            ].filter((v): v is number => v !== null);

            const facts: WorktreeFacts = {
                path,
                repoRoot,
                repo,
                branch: entry.branch,
                head: entry.head,
                present,
                locked: entry.locked,
                prunable: entry.prunable,
                verdict,
                how,
                verdictError,
                statusError,
                base: base?.ref ?? null,
                changedCount: status.changed.length,
                changed: status.changed.slice(0, SAMPLE),
                untrackedCount: status.untracked.length,
                untracked: status.untracked.slice(0, SAMPLE),
                ignored,
                stashes: stashesFor(stashes, entry.branch, entry.head),
                stashError,
                ...usersAt(path),
                lastCommitAt: commitAt,
                lastActivityAt: activity.length > 0 ? Math.max(...activity) : null,
            };
            return facts;
        },
    });

    return { repoRoot, base, facts: results, warnings };
}

/** The main checkout of the repository holding `path`, or null outside git. */
async function mainCheckoutOf(path: string): Promise<string | null> {
    if (!existsSync(path)) {
        return null;
    }

    const res = await createGit({ cwd: path }).executor.exec(
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        {
            timeout: GIT_READ_TIMEOUT_MS,
        }
    );

    if (!res.success) {
        return null;
    }

    const common = res.stdout.trim();

    if (common.endsWith("/.git")) {
        return canonicalWorktreePath(dirname(common));
    }

    // A repository made with --separate-git-dir keeps its metadata away from the checkout: the first entry of the
    // worktree list is the main checkout. A bare repository has no checkout, so its common directory stays the key.
    const main = (await createGit({ cwd: path }).worktrees()).find((entry) => entry.isMain && !entry.isBare);

    return canonicalWorktreePath(main?.path ?? common);
}

/**
 * The cleanup list: every linked worktree of the given repositories with its facts and the rules'
 * answer. Read-only: status runs without optional locks, nothing is fetched or written.
 */
export async function scanWorktrees(options: ScanOptions): Promise<WorktreeCleanupReport> {
    const started = performance.now();
    const liveMinutes = options.liveMinutes ?? DEFAULT_LIVE_MINUTES;
    const warnings: string[] = [];
    const roots = new Set<string>();

    for (const repo of options.repos) {
        const root = await mainCheckoutOf(repo);

        if (root) {
            roots.add(root);
        } else {
            warnings.push(`${repo}: not inside a git repository`);
        }
    }

    const live = options.live ?? (await readLiveUsers({ liveMinutes, readSessions: options.readSessions }));
    const only = options.only ? new Set(options.only.map(canonicalWorktreePath)) : undefined;
    const scans = await mapPool({
        items: [...roots],
        jobs: REPO_CONCURRENCY,
        task: async (repoRoot): Promise<RepoScan> => {
            try {
                return await scanRepo({ repoRoot, live, base: options.base, only });
            } catch (err) {
                log.warn({ err, repoRoot }, "worktree scan failed");
                return {
                    repoRoot,
                    base: null,
                    facts: [],
                    warnings: [`${repoRoot}: ${err instanceof Error ? err.message : String(err)}`],
                };
            }
        },
    });

    const rows: WorktreeCleanupRow[] = [];
    const bases: WorktreeCleanupReport["bases"] = [];

    const rules: AgeRule = { olderThanDays: options.olderThanDays, now: options.now };

    for (const scan of scans) {
        rows.push(...scan.facts.map((facts) => toRow(facts, rules)));
        warnings.push(...scan.warnings);

        if (scan.base) {
            bases.push({
                repoRoot: scan.repoRoot,
                base: scan.base.ref,
                source: scan.base.source,
                detail: scan.base.detail,
            });
        }
    }

    rows.sort((a, b) => a.repo.localeCompare(b.repo) || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    const elapsedMs = Math.round(performance.now() - started);
    log.info(
        { repos: roots.size, rows: rows.length, removable: rows.filter((r) => r.removable).length, elapsedMs },
        "worktree cleanup scan"
    );
    return { rows, bases, warnings, elapsedMs };
}

/** `--base <ref>` that resolved in none of the scanned repositories: every row is "merge state unknown". */
export function unresolvedBase(report: WorktreeCleanupReport, base: string | undefined): string | null {
    if (!base || report.rows.length === 0 || report.bases.length > 0) {
        return null;
    }

    return `--base ${base} does not resolve in any scanned repository`;
}

// ---------------------------------------------------------------------------
// Removal

export interface RemoveOutcome {
    path: string;
    removed: boolean;
    /** Why it was refused or what git said; empty when removed. */
    reasons: string[];
    branch: string | null;
}

/**
 * Remove worktrees the rules still call removable, re-checked right before each removal. Only
 * `git worktree remove <path>`: never `--force`, never a recursive delete. The branch stays.
 */
export async function removeWorktrees({
    paths,
    liveMinutes,
    base,
    live,
    olderThanDays,
}: {
    paths: string[];
    liveMinutes?: number;
    base?: string;
    live?: LiveUsers;
    olderThanDays?: number;
}): Promise<RemoveOutcome[]> {
    const wanted = [...new Set(paths.map(canonicalWorktreePath))];
    const fresh = await scanWorktrees({
        repos: wanted.map((p) => (existsSync(p) ? p : dirname(p))),
        liveMinutes,
        base,
        only: wanted,
        live,
        olderThanDays,
    });
    const byPath = new Map(fresh.rows.map((row) => [row.path, row]));
    const outcomes: RemoveOutcome[] = [];

    for (const path of wanted) {
        const row = byPath.get(path);

        if (!row) {
            const reason = existsSync(path)
                ? "Not a linked worktree of a known repository (the main checkout is never removed)"
                : "The folder does not exist; `git worktree prune` in its repository clears a stale entry";
            outcomes.push({ path, removed: false, reasons: [reason], branch: null });
            continue;
        }

        if (!row.removable) {
            outcomes.push({ path, removed: false, reasons: row.blockers.map((b) => b.text), branch: row.branch });
            continue;
        }

        const res = await createGit({ cwd: row.repoRoot }).executor.exec(["worktree", "remove", path], {
            cwd: row.repoRoot,
            timeout: WORKTREE_REMOVE_TIMEOUT_MS,
        });
        const gone = !existsSync(path);
        log.info({ path, branch: row.branch, success: res.success, gone, stderr: res.stderr }, "git worktree remove");
        outcomes.push({
            path,
            removed: res.success && gone,
            reasons: res.success && gone ? [] : [res.stderr.trim() || "git worktree remove failed"],
            branch: row.branch,
        });
    }

    return outcomes;
}

// ---------------------------------------------------------------------------
// Move aside: the repository's no-delete convention for a worktree that may go

export interface MoveAsideOutcome {
    path: string;
    moved: boolean;
    /** Where it went; null when it stayed. */
    to: string | null;
    /** The command that puts it back (git keeps it a working worktree at its new place). */
    restore: string | null;
    /** Why it stayed; empty when moved. */
    reasons: string[];
    branch: string | null;
    /** Set when the move worked but its journal line did not: `restore` is then the only record. */
    journalError?: string;
}

/** One line of `moved-aside.jsonl`: what went where, and how to put it back. */
export interface MoveAsideRecord {
    from: string;
    to: string;
    repoRoot: string;
    branch: string | null;
    head: string;
    restore: string;
    at: string;
}

/**
 * Move the worktrees the rules still call removable into the day's move-aside folder with
 * `git worktree move`, re-checked right before each move. Nothing is deleted: git keeps each one a
 * working worktree at its new path (branch, index and ignored files included), `restore` moves it
 * back, and the space returns when the machine clears /tmp. Refuses a move across volumes.
 */
export async function moveAsideWorktrees({
    paths,
    liveMinutes,
    base,
    live,
    olderThanDays,
    destRoot = moveAsideRoot({ context: "git-worktrees" }),
    journal,
    now = new Date(),
    moveWorktree = gitWorktreeMove,
}: {
    paths: string[];
    liveMinutes?: number;
    base?: string;
    live?: LiveUsers;
    olderThanDays?: number;
    destRoot?: string;
    journal: string;
    now?: Date;
    /** The `git worktree move` step. Tests pass a spy that wraps it. */
    moveWorktree?: typeof gitWorktreeMove;
}): Promise<MoveAsideOutcome[]> {
    const wanted = [...new Set(paths.map(canonicalWorktreePath))];
    const scan = (only: string[]) =>
        scanWorktrees({
            repos: only.map((p) => (existsSync(p) ? p : dirname(p))),
            liveMinutes,
            base,
            only,
            live,
            olderThanDays,
            now: now.getTime(),
        });
    const fresh = await scan(wanted);
    const byPath = new Map(fresh.rows.map((row) => [row.path, row]));
    const outcomes: MoveAsideOutcome[] = [];
    // Each move awaits git, so seconds pass between the scan and a later move, and another process may
    // start using that worktree meanwhile. After the first move, each path is scanned again right before
    // its own move.
    let attempted = false;

    for (const path of wanted) {
        const row = attempted
            ? (await scan([path])).rows.find((candidate) => candidate.path === path)
            : byPath.get(path);
        const stay = (reasons: string[], branch: string | null = row?.branch ?? null) =>
            outcomes.push({ path, moved: false, to: null, restore: null, reasons, branch });

        if (!row) {
            stay([
                existsSync(path)
                    ? "Not a linked worktree of a known repository (the main checkout never moves)"
                    : "The folder does not exist",
            ]);
            continue;
        }

        if (!row.removable) {
            stay(row.blockers.map((blocker) => blocker.text));
            continue;
        }

        // Claimed right before each move, never from an earlier check: a run that moves nothing creates no
        // folder, and a folder swapped since the last move is caught.
        const refusal = claimPrivateFolder(destRoot);

        if (refusal) {
            stay([refusal]);
            continue;
        }

        const parent = join(destRoot, row.repo);
        const parentProblem = claimChildFolder(destRoot, parent);

        if (parentProblem) {
            stay([parentProblem]);
            continue;
        }

        if (!sameVolume(path, parent)) {
            stay([`${parent} is on another volume: a move there would copy the whole folder, so it stays`]);
            continue;
        }

        const move = (destination: string) => moveWorktree({ repoRoot: row.repoRoot, from: path, to: destination });
        let to = freeDestination(join(canonicalWorktreePath(parent), basename(path)));
        attempted = true;
        let res = await move(to);

        // Another move-aside can take the same free name between the check and git's move, and git refuses
        // an existing destination: take the next free name, a few times.
        for (let retry = 0; !res.success && existsSync(to) && existsSync(path) && retry < 3; retry++) {
            log.info({ path, taken: to }, "move-aside: the destination was taken meanwhile; trying the next name");
            to = freeDestination(join(canonicalWorktreePath(parent), basename(path)));
            res = await move(to);
        }

        const moved = res.success && existsSync(to) && !existsSync(path);
        log.info(
            { path, to, branch: row.branch, success: res.success, moved, stderr: res.stderr },
            "git worktree move"
        );

        if (!moved) {
            stay([res.stderr.trim() || "git worktree move failed"]);
            continue;
        }

        const restore = `git -C ${escapeShellArg(row.repoRoot)} worktree move ${escapeShellArg(to)} ${escapeShellArg(path)}`;
        const record: MoveAsideRecord = {
            from: path,
            to,
            repoRoot: row.repoRoot,
            branch: row.branch,
            head: row.head,
            restore,
            at: now.toISOString(),
        };

        let journalError: string | undefined;

        try {
            mkdirSync(dirname(journal), { recursive: true });
            appendFileSync(journal, `${SafeJSON.stringify(record)}\n`);
        } catch (err) {
            journalError = err instanceof Error ? err.message : String(err);
            log.warn(
                { err, journal },
                "move-aside journal write failed; the outcome still carries the restore command"
            );
        }

        outcomes.push({
            path,
            moved: true,
            to,
            restore,
            reasons: [],
            branch: row.branch,
            ...(journalError ? { journalError } : {}),
        });
    }

    return outcomes;
}

// ---------------------------------------------------------------------------
// Disk size (the `tools du` core)
