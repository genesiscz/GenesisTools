import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import type { DiscoveredHome } from "@genesiscz/utils/ai/providers/account-features";
import { byHarness } from "@genesiscz/utils/ai/providers/alias-list";
import { CLAUDE_ALL_ACCOUNT_ID, CLAUDE_ALL_ACCOUNT_NAME } from "@genesiscz/utils/ai/usage";
import { readTail } from "@genesiscz/utils/fs/complete-lines";
import { logger } from "@genesiscz/utils/logger";
import { Storage } from "@genesiscz/utils/storage/storage";
import { accountIdForFile, resolveDriverRoots } from "./account-roots";
import {
    type AgentId,
    agentPluginId,
    type ByAgent,
    MONITOR_DRIVERS,
    type MonitorDriver,
    spendAccountRowId,
} from "./drivers";
import { type SpendEventStore, type TimeWindow, TranscriptTakenError, withSpendStore } from "./event-store";
import { readIntoStore } from "./resume";
import type { PricingTable } from "./types";

export {
    type CompleteLinesInput,
    readCompleteLines,
    readTail,
    TRANSCRIPT_WINDOW_BYTES,
} from "@genesiscz/utils/fs/complete-lines";

/**
 * `ai-spend monitor` — today, yesterday, the current week (local timezone,
 * Monday start) and the last 7 days, in well under a second, across every
 * agent that leaves usage on disk. Two tricks keep it fast:
 *
 * 1. mtime pruning: a transcript whose mtime predates the window start (local
 *    midnight six days ago, which always reaches back to the Monday too)
 *    cannot contain events inside the window (transcripts are append-only),
 *    so it is never opened.
 * 2. the event store (`event-store.ts`), which `series` and `pivot` read too:
 *    an unchanged file is never re-read, and a grown one is parsed only from
 *    the previous end-of-file offset.
 *
 * The walker touches ONLY each driver's fixed roots (~/.claude/projects,
 * ~/.codex/sessions, ~/.grok/sessions and their documented overrides). It never
 * lists process.cwd() or $HOME. Which files and which line shapes each agent
 * contributes lives in `drivers/`, never here.
 */

export interface MonitorTotals {
    cost: number;
    tokens: number;
}

export interface AgentTotals {
    today: MonitorTotals;
    yesterday: MonitorTotals;
    week: MonitorTotals;
    /** Today and the six local days before it. */
    last7d: MonitorTotals;
}

export type MonitorWindow = keyof AgentTotals;

/**
 * One account's slice of the same today/yesterday/week/last-7-days windows.
 *
 * Claude contributes exactly ONE row, `CLAUDE_ALL_ACCOUNT_ID`, because
 * `~/.claude/projects` carries no account marker (campaign decision D6).
 * Transcripts under a home no account claims report as `UNBOUND_ACCOUNT_ID`.
 */
export interface MonitorAccountSpend {
    accountId: string;
    accountName: string;
    /** Plugin id: `anthropic-sub`, `openai-sub`, `grok-sub`. */
    provider: string;
    source: AgentId;
    today: MonitorTotals;
    yesterday: MonitorTotals;
    week: MonitorTotals;
    last7d: MonitorTotals;
}

export interface MonitorReport {
    today: MonitorTotals;
    yesterday: MonitorTotals;
    week: MonitorTotals;
    last7d: MonitorTotals;
    todayDate: string;
    yesterdayDate: string;
    weekStart: string;
    /** First local day of `last7d`: six days before `todayDate`. */
    last7dStart: string;
    timezone: string;
    /** Per-agent split of the same windows. Sums to the top level. */
    agents: ByAgent<AgentTotals>;
    /**
     * Per-account split, when the caller passed accounts. Sums to the top level
     * as well, so `today.cost` never moves because this key appeared — the
     * Genesis app decodes those four leaves strictly and ignores the rest.
     */
    accounts?: MonitorAccountSpend[];
    /** Files parsed (fully or incrementally) on this run — cache misses. */
    parsedFiles: number;
    /** Recent files considered (mtime within the window). */
    recentFiles: number;
}

/** Local-clock YYYY-MM-DD (NOT the UTC slice of toISOString). */
export function localDayString(date: Date): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");

    return `${y}-${m}-${d}`;
}

/** Local midnight of the Monday of `date`'s week. */
export function mondayOfWeek(date: Date): Date {
    const midnight = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    // getDay(): Sunday=0 … Saturday=6; Monday-start offset.
    const offset = (midnight.getDay() + 6) % 7;
    midnight.setDate(midnight.getDate() - offset);

    return midnight;
}

/** Local midnight `days` calendar days before `date` (DST-safe: calendar fields, not ms). */
export function daysBefore(date: Date, days: number): Date {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() - days);
}

/**
 * All transcripts under `roots` whose mtime is >= minMtimeMs, per the driver's file test.
 *
 * A Set, because roots NEST: `resolveDriverRoots` dedupes by exact path, so a
 * discovered home and an account's `spendScope` can contribute one tree and a
 * subtree of it. Returning the same transcript twice makes every caller add its
 * events twice, which doubles the reported cost and tokens instead of failing.
 */
export function findRecentTranscripts(
    roots: string[],
    minMtimeMs: number,
    driver: MonitorDriver,
    /** Path test run BEFORE stat(), so a rejected transcript costs no syscall. */
    accept?: (file: string) => boolean,
    limit?: WalkLimit
): string[] {
    const found = new Set<string>();

    /** `toward`: the folders left on the way to the resume point. They and the point itself are always read. */
    const walk = (root: string, dir: string, depth: number, toward?: readonly string[]): void => {
        if (limit?.stoppedAt || (toward === undefined && limit?.expired())) {
            if (limit) {
                limit.stoppedAt ??= { root, dir };
            }

            return;
        }

        let entries: import("node:fs").Dirent[];
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch (err) {
            logger.debug({ err, dir }, "ai-spend monitor: unreadable dir skipped");

            return;
        }

        if (limit) {
            // A resume point means something only when every walk visits the folders in one order.
            entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        }

        const next = toward?.[0];

        for (const entry of entries) {
            const full = join(dir, entry.name);

            if (entry.isDirectory()) {
                if (depth < driver.maxDepth && (next === undefined || entry.name >= next)) {
                    walk(root, full, depth + 1, entry.name === next ? toward?.slice(1) : undefined);
                }

                continue;
            }

            if (!entry.isFile() || !driver.isTranscript(entry.name)) {
                continue;
            }

            if (accept && !accept(full)) {
                continue;
            }

            try {
                if (statSync(full).mtimeMs >= minMtimeMs) {
                    found.add(full);
                }
            } catch (err) {
                logger.debug({ err, file: full }, "ai-spend monitor: stat failed");
            }
        }
    };

    const resume = limit?.resume;
    const resumeRoot = resume ? roots.indexOf(resume.root) : -1;

    for (const [index, root] of roots.entries()) {
        if (index < resumeRoot || !existsSync(root)) {
            continue;
        }

        const toward =
            resume && index === resumeRoot ? relative(root, resume.dir).split(sep).filter(Boolean) : undefined;
        walk(root, root, 0, toward);
    }

    return [...found];
}

/** The first folder a stopped walk did not read, and the root it was walking. */
interface WalkPoint {
    root: string;
    dir: string;
}

/** Bounds a walk in time. A walk that starts at `resume` reads at least that folder, so repeated short walks end. */
interface WalkLimit {
    /** Asked before each folder: true stops the walk with what it has. */
    expired: () => boolean;
    resume?: WalkPoint;
    /** Set by the walk when it stopped early. */
    stoppedAt?: WalkPoint;
}

function walkLimit(deadline: number, resume?: WalkPoint): WalkLimit {
    return { expired: () => performance.now() >= deadline, resume };
}

/** Where the walks of one agent's trees stand, kept in the store between runs. */
interface Sweep {
    /** Epoch ms of the last FULL tree sweep. */
    sweepAt: number;
    /**
     * The roots the last sweep walked, sorted and joined. Another set of roots (`--all-homes`, an account that was
     * removed) forces a sweep: between sweeps only known folders are looked at.
     */
    rootsKey?: string;
    /** First-level children (project dirs) of the roots at the last sweep. */
    rootChildren: string[];
    /** Where a sweep that ran out of time goes on, and the roots it walks in their order. Absent when the last one ended. */
    unfinished?: WalkPoint & { roots: string };
}

/**
 * A full walk of the transcript trees costs seconds on this class of machine
 * (~11.5k Claude files, ~33k Grok directory entries), so it runs at most once
 * per TTL. Between sweeps the fast path stats only the known-recent files and
 * readdirs their parent dirs — appends, new sibling transcripts and brand new
 * project dirs are caught immediately; a genuinely new file in a
 * previously-quiet DEEP directory waits for the next sweep.
 */
const SWEEP_TTL_MS = 10 * 60 * 1000;
const SWEEP_BUDGET_MS = 8_000;

function sweepFact(agent: AgentId): string {
    return `sweep:${agent}`;
}

function listRootChildren(roots: string[]): string[] {
    const children: string[] = [];

    for (const root of roots) {
        if (!existsSync(root)) {
            continue;
        }

        try {
            for (const entry of readdirSync(root, { withFileTypes: true })) {
                if (entry.isDirectory()) {
                    children.push(join(root, entry.name));
                }
            }
        } catch (err) {
            logger.debug({ err, root }, "ai-spend monitor: root unreadable");
        }
    }

    return children;
}

/** Between sweeps: known files + new siblings in hot dirs + fully-walked new project dirs. */
function fastCandidates(options: {
    driver: MonitorDriver;
    roots: string[];
    sweep: Sweep;
    known: Iterable<string>;
    minMtimeMs: number;
    /** When the walks of new project dirs stop (`performance.now()`). */
    deadline: number;
}): string[] {
    const { driver, roots, sweep, minMtimeMs, deadline } = options;
    const out = new Set(options.known);
    const hotDirs = new Set<string>();

    for (const file of out) {
        hotDirs.add(join(file, ".."));
    }

    const knownChildren = new Set(sweep.rootChildren);

    // ⚠️ This block MUTATES `sweep.rootChildren`, and the caller persists the
    // sweep afterwards. That is deliberate: a project directory created since
    // the last sweep has to be recorded, or every later fast pass would rescan
    // it from scratch. Keep the mutation here rather than hiding it in a helper
    // that reads as pure discovery.
    for (const child of listRootChildren(roots)) {
        if (knownChildren.has(child)) {
            continue;
        }

        const limit = walkLimit(deadline);

        for (const file of findRecentTranscripts([child], minMtimeMs, driver, undefined, limit)) {
            out.add(file);
        }

        // A child whose walk was cut stays unknown, so the next pass walks it again.
        if (!limit.stoppedAt) {
            sweep.rootChildren.push(child);
        }
    }

    for (const dir of hotDirs) {
        let entries: import("node:fs").Dirent[];
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch (err) {
            logger.debug({ err, dir }, "ai-spend monitor: hot dir unreadable");
            continue;
        }

        for (const entry of entries) {
            if (!entry.isFile() || !driver.isTranscript(entry.name)) {
                continue;
            }

            const full = join(dir, entry.name);

            if (out.has(full)) {
                continue;
            }

            try {
                if (statSync(full).mtimeMs >= minMtimeMs) {
                    out.add(full);
                }
            } catch (err) {
                logger.debug({ err, file: full }, "ai-spend monitor: sibling stat failed");
            }
        }
    }

    return [...out];
}

export interface BuildMonitorOptions {
    home?: string;
    now?: Date;
    storage?: Storage;
    pricing: PricingTable;
    /** Enabled accounts, so transcripts under their homes carry an account id. */
    accounts?: readonly AccountEntry[];
    /**
     * Extra homes on disk, per agent, from `--all-homes`. The caller awaits
     * `plugin.accounts.discoverHomes()` — this function stays synchronous, and
     * every reader of the monitor with it.
     */
    discoveredHomes?: Partial<ByAgent<readonly DiscoveredHome[]>>;
    /**
     * Report only these account rows, and only their spend. `"(unbound)"` and
     * `"claude-all"` are valid entries. Absent means every account, which is
     * what the Genesis app asks for.
     */
    accountIds?: readonly string[];
    /** Injectable readers (tests spy on which files get opened). */
    readTailFn?: typeof readTail;
    /** The largest read of one file (tests; default TRANSCRIPT_WINDOW_BYTES). */
    readWindowBytes?: number;
    /** Full-sweep interval override (tests; 0 = sweep every run). */
    sweepTtlMs?: number;
    /** How long one agent's sweep may walk before it keeps the known files instead (tests). */
    sweepBudgetMs?: number;
    /** Subset of agents to read. Defaults to all of them. */
    drivers?: readonly MonitorDriver[];
}

interface ScanResult {
    parsedFiles: number;
    recentFiles: number;
    /** The agent's transcripts in scope, by the store's number, each with the account that owns its root today. */
    accountOf: Map<number, string | undefined>;
}

interface ScanOptions {
    driver: MonitorDriver;
    store: SpendEventStore;
    home: string;
    now: Date;
    minMtimeMs: number;
    sweepTtlMs: number;
    sweepBudgetMs: number;
    tailReader: typeof readTail;
    windowBytes?: number;
    accounts?: readonly AccountEntry[];
    discoveredHomes?: readonly DiscoveredHome[];
}

function scanAgent(options: ScanOptions): ScanResult {
    const { driver, store, now, minMtimeMs, tailReader, windowBytes } = options;
    const driverRoots = resolveDriverRoots({
        driver,
        userHome: options.home,
        accounts: options.accounts,
        discoveredHomes: options.discoveredHomes,
    });
    // Sorted, so a reordered account list is no scope change and a stopped walk goes on in the same order.
    const roots = driverRoots.map((root) => root.path).sort();
    const rootsKey = roots.join("\n");
    const sweep = store.readFact<Sweep>(sweepFact(driver.id)) ?? { sweepAt: 0, rootChildren: [] };
    const sweepDue = sweep.rootsKey !== rootsKey || now.getTime() - sweep.sweepAt >= options.sweepTtlMs;
    // The store also holds transcripts of roots that left the scope: another door may still ask for them.
    const known = new Map(
        store
            .transcripts(driver.id, minMtimeMs)
            .filter(({ path }) => roots.some((root) => path.startsWith(join(root, sep))))
            .map((transcript) => [transcript.path, transcript])
    );
    const deadline = performance.now() + options.sweepBudgetMs;
    const fast = () => fastCandidates({ driver, roots, sweep, known: known.keys(), minMtimeMs, deadline });
    let files: string[];
    // False when the walk stopped at its time budget: the roots are then not walked to the end.
    let complete = true;
    let { unfinished } = sweep;

    if (sweepDue) {
        const resume = sweep.unfinished?.roots === rootsKey ? sweep.unfinished : undefined;
        const limit = walkLimit(deadline, resume);
        files = findRecentTranscripts(roots, minMtimeMs, driver, undefined, limit);
        complete = limit.stoppedAt === undefined;
        unfinished = limit.stoppedAt && { ...limit.stoppedAt, roots: rootsKey };

        // The known files still count when this walk did not visit every folder, so a slow disk never shrinks a total.
        if (!complete || resume) {
            files = [...new Set([...files, ...fast()])];
        }
    } else {
        files = fast();
    }

    const accountOf = new Map<number, string | undefined>();
    let parsedFiles = 0;

    for (const file of files) {
        store.commitWhenDue();
        let stat: import("node:fs").Stats;
        try {
            stat = statSync(file);
        } catch (err) {
            logger.debug({ err, file }, "ai-spend monitor: file vanished mid-run");
            const gone = known.get(file);
            store.forget(gone ? [gone.file] : []);
            continue;
        }

        try {
            const read = readIntoStore({
                store,
                driver,
                file,
                stat,
                known: known.get(file) ?? store.transcript(file),
                tailReader,
                windowBytes,
            });
            parsedFiles += read.parsed ? 1 : 0;
            accountOf.set(read.transcript.file, accountIdForFile(file, driverRoots));
        } catch (err) {
            if (!(err instanceof TranscriptTakenError)) {
                throw err;
            }

            logger.debug({ err }, "ai-spend monitor: a transcript is left to the other reader");
        }
    }

    // Stamped only here, after every file was read: a run killed before this sweeps again, from where the last one began.
    store.writeFact(sweepFact(driver.id), {
        ...sweep,
        unfinished,
        ...(sweepDue && complete ? { sweepAt: now.getTime(), rootsKey, rootChildren: listRootChildren(roots) } : {}),
    });

    logger.debug(
        { agent: driver.id, roots, sweepDue, files: files.length, parsedFiles },
        "ai-spend monitor: agent scanned"
    );

    return { parsedFiles, recentFiles: files.length, accountOf };
}

function emptyAgentTotals(): AgentTotals {
    return {
        today: { cost: 0, tokens: 0 },
        yesterday: { cost: 0, tokens: 0 },
        week: { cost: 0, tokens: 0 },
        last7d: { cost: 0, tokens: 0 },
    };
}

function addSums(target: MonitorTotals, sums: MonitorTotals): void {
    target.cost += sums.cost;
    target.tokens += sums.tokens;
}

function newAccountRow(agent: AgentId, rowId: string, accounts: readonly AccountEntry[]): MonitorAccountSpend {
    const provider = agentPluginId(agent);
    const empty = emptyAgentTotals();

    if (rowId === CLAUDE_ALL_ACCOUNT_ID) {
        return { accountId: rowId, accountName: CLAUDE_ALL_ACCOUNT_NAME, provider, source: agent, ...empty };
    }

    const account = accounts.find((candidate) => candidate.id === rowId);

    return {
        accountId: rowId,
        // The unbound row prints its own marker; a bound row whose account has
        // since been deleted falls back to the id rather than inventing a name.
        accountName: account?.name ?? rowId,
        provider: account?.provider ?? provider,
        source: agent,
        ...empty,
    };
}

const WINDOW_NAMES: readonly MonitorWindow[] = ["today", "yesterday", "week", "last7d"];

export function buildMonitorReport(options: BuildMonitorOptions): MonitorReport {
    const storage = options.storage ?? new Storage("ai-spend");
    return withSpendStore({ storage }, (store) => monitorReport(store, options));
}

function monitorReport(store: SpendEventStore, options: BuildMonitorOptions): MonitorReport {
    const now = options.now ?? new Date();
    const home = options.home ?? homedir();
    const drivers = options.drivers ?? MONITOR_DRIVERS;
    const today = daysBefore(now, 0);
    const yesterday = daysBefore(now, 1);
    const weekStart = mondayOfWeek(now);
    const last7dStart = daysBefore(now, 6);
    const end = daysBefore(now, -1).getTime();
    const windows: Record<MonitorWindow, TimeWindow> = {
        today: { from: today.getTime(), to: end },
        yesterday: { from: yesterday.getTime(), to: today.getTime() },
        week: { from: weekStart.getTime(), to: end },
        last7d: { from: last7dStart.getTime(), to: end },
    };
    // Six days back always reaches the Monday as well (a Sunday is six days after
    // it), so one window serves the week and the last seven days. `min` keeps
    // that true even if the week start ever moves.
    const minMtimeMs = Math.min(weekStart.getTime(), last7dStart.getTime());
    const agents: ByAgent<AgentTotals> = byHarness(() => emptyAgentTotals());
    const overall = emptyAgentTotals();
    // Only the agents scanned on this run may contribute. An unscanned agent still
    // has events in the store, and reporting those next to freshly refreshed
    // ones would silently mix stale and current figures.
    const agentOf = new Map<number, { agent: AgentId; accountId?: string }>();
    let parsedFiles = 0;
    let recentFiles = 0;

    store.setPrices(options.pricing);
    store.prune(now);

    for (const driver of drivers) {
        const result = scanAgent({
            driver,
            store,
            home,
            now,
            minMtimeMs,
            sweepTtlMs: options.sweepTtlMs ?? SWEEP_TTL_MS,
            sweepBudgetMs: options.sweepBudgetMs ?? SWEEP_BUDGET_MS,
            tailReader: options.readTailFn ?? readTail,
            windowBytes: options.readWindowBytes,
            accounts: options.accounts,
            discoveredHomes: options.discoveredHomes?.[driver.id],
        });
        parsedFiles += result.parsedFiles;
        recentFiles += result.recentFiles;
        for (const [file, accountId] of result.accountOf) {
            agentOf.set(file, { agent: driver.id, accountId });
        }
    }

    // The rest only reads: another process need not wait for it.
    store.commit();
    const wantedAccounts = options.accountIds ? new Set(options.accountIds) : undefined;
    // Keyed by agent AND account: the unbound codex row and the unbound grok row
    // are two different piles of money.
    const rows = new Map<string, MonitorAccountSpend>();
    const sums = store.sums(
        new Set(agentOf.keys()),
        WINDOW_NAMES.map((name) => windows[name])
    );

    for (const [file, { agent, accountId }] of agentOf) {
        const spent = sums.get(file);
        const rowId = spendAccountRowId(agent, accountId);

        // `--account` restricts the totals too, not just the breakdown: a
        // number labelled "one account" that summed every account would be
        // worse than no number at all. Genesis passes no filter, so its four
        // leaves stay the full sum.
        if (!spent || (wantedAccounts && !wantedAccounts.has(rowId))) {
            continue;
        }

        const key = `${agent}:${rowId}`;
        const row = rows.get(key) ?? newAccountRow(agent, rowId, options.accounts ?? []);
        rows.set(key, row);

        for (const [i, name] of WINDOW_NAMES.entries()) {
            addSums(agents[agent][name], spent[i]);
            addSums(overall[name], spent[i]);
            addSums(row[name], spent[i]);
        }
    }

    return {
        ...overall,
        todayDate: localDayString(today),
        yesterdayDate: localDayString(yesterday),
        weekStart: localDayString(weekStart),
        last7dStart: localDayString(last7dStart),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        agents,
        accounts: accountBreakdown(rows, options),
        parsedFiles,
        recentFiles,
    };
}

/**
 * The `accounts` array, or nothing at all.
 *
 * Nothing when the caller never asked about accounts: a bare `monitor` would
 * otherwise grow an "(unbound)" row that is a verbatim copy of `agents.codex`,
 * which reads like a finding and is only an artefact. Rows that earned nothing
 * in the last 7 days are dropped for the same reason (the week lies inside it).
 */
function accountBreakdown(
    rows: Map<string, MonitorAccountSpend>,
    options: BuildMonitorOptions
): MonitorAccountSpend[] | undefined {
    const asked =
        (options.accounts?.length ?? 0) > 0 ||
        options.discoveredHomes !== undefined ||
        options.accountIds !== undefined;

    if (!asked) {
        return undefined;
    }

    return [...rows.values()]
        .filter((row) => row.last7d.tokens > 0 || row.last7d.cost > 0)
        .sort((a, b) => a.accountName.localeCompare(b.accountName) || a.source.localeCompare(b.source));
}
