import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import type { DiscoveredHome } from "@genesiscz/utils/ai/providers/account-features";
import { byHarness } from "@genesiscz/utils/ai/providers/alias-list";
import { CLAUDE_ALL_ACCOUNT_ID, CLAUDE_ALL_ACCOUNT_NAME } from "@genesiscz/utils/ai/usage";
import { isZstdPath } from "@genesiscz/utils/compress/zstd";
import { readWholeTextSync } from "@genesiscz/utils/fs/read-lines";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync, Storage } from "@genesiscz/utils/storage/storage";
import { accountIdForFile, resolveDriverRoots } from "./account-roots";
import {
    AGENT_IDS,
    type AgentId,
    agentPluginId,
    type ByAgent,
    type DriverUsageEvent,
    MONITOR_DRIVERS,
    type MonitorDriver,
    spendAccountRowId,
} from "./drivers";
import { eventCostEstimate } from "./reports/cost";
import type { PricingTable } from "./types";

/**
 * `ai-spend monitor` — today, yesterday, the current week (local timezone,
 * Monday start) and the last 7 days, in well under a second, across every
 * agent that leaves usage on disk. Two tricks keep it fast:
 *
 * 1. mtime pruning: a transcript whose mtime predates the window start (local
 *    midnight six days ago, which always reaches back to the Monday too)
 *    cannot contain events inside the window (transcripts are append-only),
 *    so it is never opened.
 * 2. incremental cache: per file we persist (size, mtime, byte offset, per-day
 *    sums, driver resume state). An unchanged file is never re-read; a grown
 *    file is parsed only from the previous end-of-file offset.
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

interface DaySums {
    cost: number;
    tokens: number;
}

interface FileCacheEntry {
    size: number;
    mtimeMs: number;
    /**
     * Account the file's root belonged to on the LAST run, re-stamped every run
     * from the current root map. Never trusted across runs: binding a home to
     * an account later must not leave the cached rows tagged unbound.
     */
    accountId?: string;
    /** Byte offset already parsed (== size unless the file shrank). */
    offset: number;
    /** One row per usage event; its ids are also the dedup set for the next parse. */
    events: Array<DaySums & { id: string; day: string; sidechain?: boolean }>;
    /** Driver resume state (codex's sticky model and cumulative totals). */
    state?: unknown;
}

interface AgentCache {
    /** Epoch ms of the last FULL tree sweep. */
    sweepAt: number;
    /**
     * The roots the last sweep walked, sorted and joined.
     *
     * Between sweeps the fast path seeds its candidates from every cached file
     * and the report sums every cached row, neither of which consults the
     * roots. So `--all-homes` once, then without it inside the TTL, kept the
     * extra home's money in the second answer (relabelled unbound), and the
     * same held for disabling or removing an account. A changed root set forces
     * the sweep, whose live-set prune then drops the rows that left scope.
     *
     * Absent on a cache written before this field existed, which reads as
     * "changed" and costs exactly one extra sweep.
     */
    rootsKey?: string;
    /** First-level children (project dirs) of the roots at the last sweep. */
    rootChildren: string[];
    /** Where a sweep that ran out of time goes on, and the roots it walks in their order. Absent when the last one ended. */
    unfinished?: WalkPoint & { roots: string };
    files: Record<string, FileCacheEntry>;
}

/**
 * Bumped to 6 when the window grew from "since Monday" to "the last 7 days":
 * a v5 cache pruned every file older than Monday, so on a Tuesday it holds no
 * rows for the Wednesday-to-Sunday before. Keeping it would report a short
 * yesterday and last 7 days until the next sweep; one full re-parse is cheaper
 * than a wrong number.
 * Bumped to 8 when Codex stopped counting a call twice (record and token_count), which the cached
 * event rows still held.
 * Bumped to 9 when grok's recorded cost stopped being its list price and Claude's one-hour cache
 * writes got their own rate: a cached row holds a cost computed under the old rules.
 * Bumped to 10 when GPT-6.1 Terra got catalog prices: a Terra row cached before them holds a $0 cost.
 * Bumped to 11 when a Claude fast-mode call got its fast-tier rates and Fable 5.2 got catalog prices: a fast row
 * cached before holds a standard-rate cost, and a Fable 5.2 row a $0 cost.
 * Bumped to 12 for GPT-6.3 and GPT-6.2 rates and the end of the GPT-5.6 Sol promotion.
 * Bumped to 5 for Astra context/fast pricing and Codex cache-write tokens.
 * Previously bumped to 4 when file rows gained `accountId`: a v3 row has no account tag,
 * and reporting it under "(unbound)" would be a guess. Discarding the file
 * costs one full re-parse and gets every row tagged from the live root map.
 */
interface MonitorCache {
    version: 12;
    agents: ByAgent<AgentCache>;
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
const CHECKPOINT_MS = 2_000;

function cachePath(storage: Storage): string {
    return join(storage.getCacheDir(), "monitor-cache.json");
}

function freshAgentCache(): AgentCache {
    return { sweepAt: 0, rootChildren: [], files: {} };
}

function freshCache(): MonitorCache {
    return {
        version: 12,
        agents: byHarness(() => freshAgentCache()),
    };
}

/**
 * The version number alone cannot vouch for a row: two layouts have carried the same number
 * (observed 2026-10-05, a v7 file holding the old `days` rows while the code read `events`, so
 * every `tools ai-spend monitor` died on `entry.events.map` and the usage popup showed it as an
 * error). A row of the wrong shape costs one re-parse of its file, never a crash.
 */
function isFileEntry(entry: unknown): entry is FileCacheEntry {
    const row = entry as Partial<FileCacheEntry> | null;

    return (
        typeof row === "object" &&
        row !== null &&
        typeof row.size === "number" &&
        typeof row.mtimeMs === "number" &&
        typeof row.offset === "number" &&
        Array.isArray(row.events) &&
        row.events.every(isEventRow)
    );
}

function isEventRow(event: unknown): boolean {
    if (typeof event !== "object" || event === null) {
        return false;
    }

    const row = event as Record<string, unknown>;
    return (
        typeof row.id === "string" &&
        typeof row.day === "string" &&
        typeof row.cost === "number" &&
        typeof row.tokens === "number"
    );
}

function loadCache(storage: Storage): MonitorCache {
    const path = cachePath(storage);

    if (!existsSync(path)) {
        return freshCache();
    }

    try {
        const raw = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }) as MonitorCache;

        if (raw?.version === 12 && raw.agents) {
            const cache = freshCache();

            for (const id of AGENT_IDS) {
                const agent = raw.agents[id];

                if (agent?.files) {
                    const files = Object.entries(agent.files).filter(([, entry]) => isFileEntry(entry));
                    const dropped = Object.keys(agent.files).length - files.length;

                    if (dropped > 0) {
                        logger.debug(
                            { path, agent: id, dropped },
                            "ai-spend monitor: cache rows of another shape dropped"
                        );
                    }

                    // A dropped row's transcript may sit in a directory the fast pass already
                    // knows, so only a full sweep from the first folder is sure to parse it again.
                    cache.agents[id] = {
                        ...agent,
                        files: Object.fromEntries(files),
                        ...(dropped > 0 ? { sweepAt: 0, unfinished: undefined } : {}),
                    };
                }
            }

            return cache;
        }
    } catch (err) {
        logger.debug({ err, path }, "ai-spend monitor: cache unreadable, rebuilding");
    }

    return freshCache();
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
    cache: AgentCache;
    minMtimeMs: number;
    /** When the walks of new project dirs stop (`performance.now()`). */
    deadline: number;
}): string[] {
    const { driver, roots, cache, minMtimeMs, deadline } = options;
    const out = new Set(Object.keys(cache.files));
    const hotDirs = new Set<string>();

    for (const file of out) {
        hotDirs.add(join(file, ".."));
    }

    const knownChildren = new Set(cache.rootChildren);

    // ⚠️ This block MUTATES `cache.rootChildren`, and the caller persists the
    // cache afterwards. That is deliberate: a project directory created since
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
            cache.rootChildren.push(child);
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

/**
 * Read the file from `offset` to EOF (append-only tail).
 *
 * Exported because the series event cache (`events-cache.ts`) needs the exact
 * same incremental read: two implementations of "parse only what was appended"
 * would drift, and the one that drifted would silently lose events.
 */
export function readTail(path: string, offset: number, size: number): string {
    // A `.jsonl.zst` (a Codex rollout Codex compressed) never grows: read it whole once, then there is no tail.
    if (isZstdPath(path)) {
        return offset === 0 ? readWholeTextSync(path) : "";
    }

    const length = size - offset;
    const fd = openSync(path, "r");

    try {
        const buffer = Buffer.alloc(length);
        let read = 0;

        while (read < length) {
            const n = readSync(fd, buffer, read, length - read, offset + read);

            if (n <= 0) {
                break;
            }

            read += n;
        }

        return buffer.subarray(0, read).toString("utf8");
    } finally {
        closeSync(fd);
    }
}

/**
 * The most one read of a transcript holds. A string cannot pass 2^31 - 1 characters, and a Claude transcript passed
 * 2.4 GB on 2026-12-09: every monitor run then failed on it and saved nothing.
 */
export const TRANSCRIPT_WINDOW_BYTES = 64 * 1024 * 1024;
/** A line longer than this is skipped (with a warning) instead of read whole. */
const MAX_LINE_BYTES = 512 * 1024 * 1024;

export interface CompleteLinesInput {
    file: string;
    offset: number;
    size: number;
    tailReader: typeof readTail;
    /** Hands over each run of complete lines, at most a window long. */
    onLines: (lines: string) => void;
    windowBytes?: number;
}

/**
 * Reads `file` from `offset` to `size` in windows that end at a newline, so a file of any size never becomes one
 * string. Returns the offset after the last complete line: a line the writer has not finished is read again on the
 * next run. A `.jsonl.zst` (never appended to, its offsets count decompressed bytes) is read in one call.
 */
export function readCompleteLines(input: CompleteLinesInput): number {
    const { file, size, tailReader, onLines } = input;
    const windowBytes = input.windowBytes ?? TRANSCRIPT_WINDOW_BYTES;
    let offset = input.offset;

    if (isZstdPath(file)) {
        const text = tailReader(file, offset, size);
        const complete = text.slice(0, text.lastIndexOf("\n") + 1);
        onLines(complete);
        return offset + Buffer.byteLength(complete, "utf8");
    }

    let window = windowBytes;

    while (offset < size) {
        const end = Math.min(size, offset + window);
        const chunk = tailReader(file, offset, end);
        const lastNewline = chunk.lastIndexOf("\n");

        if (lastNewline < 0) {
            if (end === size) {
                break;
            }

            if (window < MAX_LINE_BYTES) {
                window *= 2;
                continue;
            }

            logger.warn(
                { file, offset, skippedBytes: end - offset, maxLineBytes: MAX_LINE_BYTES },
                "ai-spend: a line longer than the read limit is skipped"
            );
            offset = end;
            continue;
        }

        const complete = chunk.slice(0, lastNewline + 1);
        onLines(complete);
        offset += Buffer.byteLength(complete, "utf8");
        window = windowBytes;
    }

    return offset;
}

interface ParseChunkOptions {
    driver: MonitorDriver;
    file: string;
    entry: FileCacheEntry;
    chunk: string;
    pricing: PricingTable;
    /** The ids of `entry.events`, built once per file scan: every read window adds to the same set. */
    seen: Set<string>;
}

function parseChunk(options: ParseChunkOptions): void {
    const { driver, entry, chunk, pricing, seen } = options;
    const parser = driver.createParser({ file: options.file, state: entry.state });

    const emit = (event: DriverUsageEvent): void => {
        const when = new Date(event.timestamp);

        // Validate BEFORE the dedup bookkeeping. Recording the id first would burn
        // it on an unusable event, and a later well-formed record carrying the same
        // id (a streaming rewrite that finally has a timestamp) would be suppressed.
        if (Number.isNaN(when.getTime())) {
            logger.debug({ agent: driver.id, id: event.id }, "ai-spend monitor: event has no usable timestamp");

            return;
        }

        if (seen.has(event.id)) {
            return;
        }

        seen.add(event.id);

        const day = localDayString(when);
        const tokens = event.inputTokens + event.outputTokens + event.cacheCreationTokens + event.cacheReadTokens;
        // The reports' own policy: a recorded cost wins only where it is the list price.
        const cost =
            eventCostEstimate({ ...event, source: driver.id }, pricing, "auto", driver.priceCandidates(event.model))
                .costUSD ?? 0;

        entry.events.push({ id: event.id, day, cost, tokens, sidechain: event.isSidechain });
    };

    for (const line of chunk.split("\n")) {
        parser.parseLine(line, emit);
    }

    entry.state = parser.snapshot();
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
    /** How often a long parse saves its progress (tests; 0 = after every file). */
    checkpointMs?: number;
    /** Subset of agents to read. Defaults to all of them. */
    drivers?: readonly MonitorDriver[];
}

interface ScanResult {
    parsedFiles: number;
    recentFiles: number;
    /** The cache changed, so it must be written back. */
    dirty: boolean;
}

interface ScanOptions {
    driver: MonitorDriver;
    cache: AgentCache;
    home: string;
    now: Date;
    minMtimeMs: number;
    sweepTtlMs: number;
    sweepBudgetMs: number;
    /** Called between two files: saves what has been parsed so far when the last save is old enough. */
    checkpoint: () => void;
    pricing: PricingTable;
    tailReader: typeof readTail;
    windowBytes?: number;
    accounts?: readonly AccountEntry[];
    discoveredHomes?: readonly DiscoveredHome[];
}

function scanAgent(options: ScanOptions): ScanResult {
    const { driver, cache, now, minMtimeMs, pricing, tailReader } = options;
    const driverRoots = resolveDriverRoots({
        driver,
        userHome: options.home,
        accounts: options.accounts,
        discoveredHomes: options.discoveredHomes,
    });
    // Sorted, so a reordered account list is no scope change and a stopped walk goes on in the same order.
    const roots = driverRoots.map((root) => root.path).sort();
    const rootsKey = roots.join("\n");
    const rootsChanged = cache.rootsKey !== rootsKey;
    const sweepDue = rootsChanged || now.getTime() - cache.sweepAt >= options.sweepTtlMs;
    let files: string[];
    // False when the walk stopped at its time budget: the roots are then not walked to the end.
    let complete = true;
    let parsedFiles = 0;
    // A sweep moves sweepAt and may drop rows; anything else marks the cache below.
    let dirty = sweepDue;

    // The report sums every cached row, so a root that left the scope must not wait for a sweep that ends in time. Asked
    // on every run: a sweep that stopped early cached rows of roots that `rootsKey` does not name yet.
    for (const file of Object.keys(cache.files)) {
        if (!roots.some((root) => file.startsWith(join(root, sep)))) {
            delete cache.files[file];
            dirty = true;
        }
    }

    const deadline = performance.now() + options.sweepBudgetMs;
    let unfinished = cache.unfinished;

    if (sweepDue) {
        const resume = cache.unfinished?.roots === rootsKey ? cache.unfinished : undefined;
        const limit = walkLimit(deadline, resume);
        files = findRecentTranscripts(roots, minMtimeMs, driver, undefined, limit);
        complete = limit.stoppedAt === undefined;
        unfinished = limit.stoppedAt && { ...limit.stoppedAt, roots: rootsKey };

        // The known files still count when this walk did not visit every folder, so a slow disk never shrinks a total.
        if (!complete || resume) {
            files = [...new Set([...files, ...fastCandidates({ driver, roots, cache, minMtimeMs, deadline })])];
        }
    } else {
        files = fastCandidates({ driver, roots, cache, minMtimeMs, deadline });
    }

    for (const file of files) {
        let stat: import("node:fs").Stats;
        try {
            stat = statSync(file);
        } catch (err) {
            logger.debug({ err, file }, "ai-spend monitor: file vanished mid-run");
            dirty ||= file in cache.files;
            delete cache.files[file];
            continue;
        }

        const cached = cache.files[file];

        if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
            continue;
        }

        let entry: FileCacheEntry;

        // A `.jsonl.zst` is never appended to, and its offset counts decompressed bytes: a changed one is parsed whole.
        if (cached && stat.size > cached.size && cached.offset > 0 && !isZstdPath(file)) {
            // Append-only growth: parse just the tail.
            entry = cached;
        } else {
            entry = { size: 0, mtimeMs: 0, offset: 0, events: [] };
        }

        // A live agent appends to these files, so a stat can land mid-line. Parse
        // only through the last newline and leave the offset there: the trailing
        // fragment is re-read whole once the writer finishes it. Advancing to
        // stat.size instead would split that line across two runs, and neither
        // half would parse, so the request would never be counted.
        const seen = new Set(entry.events.map((event) => event.id));
        entry.offset = readCompleteLines({
            file,
            offset: entry.offset,
            size: stat.size,
            tailReader,
            windowBytes: options.windowBytes,
            onLines: (chunk) => parseChunk({ driver, file, entry, chunk, pricing, seen }),
        });
        entry.size = stat.size;
        entry.mtimeMs = stat.mtimeMs;
        cache.files[file] = entry;
        parsedFiles++;
        dirty = true;
        options.checkpoint();
    }

    // Re-stamped for every candidate, not just the parsed ones: binding a home
    // to an account does not touch the transcripts, so a cache-hit file would
    // otherwise keep yesterday's unbound tag forever.
    for (const file of files) {
        const entry = cache.files[file];

        if (entry) {
            const accountId = accountIdForFile(file, driverRoots);
            const cutoff = localDayString(new Date(minMtimeMs));
            const events = entry.events.filter((event) => event.day >= cutoff);
            dirty ||= entry.accountId !== accountId || events.length !== entry.events.length;
            entry.accountId = accountId;
            entry.events = events;
        }
    }

    // Stamped only here, after every file was read: a run killed before this sweeps again, from where the last one began.
    cache.unfinished = unfinished;

    if (sweepDue && complete) {
        cache.sweepAt = now.getTime();
        cache.rootsKey = rootsKey;
        cache.rootChildren = listRootChildren(roots);
        // Drop cache rows for files that fell out of the window (or were deleted).
        const live = new Set(files);

        for (const [key, entry] of Object.entries(cache.files)) {
            // A sweep in several parts lists every known file, so the age decides there.
            if (!live.has(key) || entry.mtimeMs < minMtimeMs) {
                delete cache.files[key];
            }
        }
    }

    logger.debug(
        { agent: driver.id, roots, sweepDue, rootsChanged, files: files.length, parsedFiles },
        "ai-spend monitor: agent scanned"
    );

    return { parsedFiles, recentFiles: files.length, dirty };
}

function emptyAgentTotals(): AgentTotals {
    return {
        today: { cost: 0, tokens: 0 },
        yesterday: { cost: 0, tokens: 0 },
        week: { cost: 0, tokens: 0 },
        last7d: { cost: 0, tokens: 0 },
    };
}

function addSums(target: MonitorTotals, sums: DaySums): void {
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

export function buildMonitorReport(options: BuildMonitorOptions): MonitorReport {
    const now = options.now ?? new Date();
    const home = options.home ?? homedir();
    const storage = options.storage ?? new Storage("ai-spend");
    const tailReader = options.readTailFn ?? readTail;
    const drivers = options.drivers ?? MONITOR_DRIVERS;
    const weekStartDate = mondayOfWeek(now);
    const todayDate = localDayString(now);
    const yesterdayDate = localDayString(daysBefore(now, 1));
    const weekStart = localDayString(weekStartDate);
    const last7dStartDate = daysBefore(now, 6);
    const last7dStart = localDayString(last7dStartDate);
    const cache = loadCache(storage);
    // Six days back always reaches the Monday as well (a Sunday is six days after
    // it), so one window serves the week and the last seven days. `min` keeps
    // that true even if the week start ever moves.
    const minMtimeMs = Math.min(weekStartDate.getTime(), last7dStartDate.getTime());
    const sweepTtlMs = options.sweepTtlMs ?? SWEEP_TTL_MS;
    const agents: ByAgent<AgentTotals> = byHarness(() => emptyAgentTotals());
    let parsedFiles = 0;
    let recentFiles = 0;
    let dirty = false;
    // A run the caller kills (the popup gives it 15 s) keeps what it parsed, so the next one does not start over.
    let saveFailed = false;
    const save = (): void => {
        dirty = false;

        try {
            atomicWriteFileSync(cachePath(storage), SafeJSON.stringify(cache, { strict: true }));
        } catch (err) {
            // The cache only spares the next run a parse, so a full disk must not cost this run its answer.
            if (!saveFailed) {
                logger.warn({ err }, "ai-spend monitor: the cache was not saved; the next run parses again");
            }

            saveFailed = true;
        }
    };
    let savedAt = performance.now();
    const checkpoint = (): void => {
        if (performance.now() - savedAt >= (options.checkpointMs ?? CHECKPOINT_MS)) {
            save();
            savedAt = performance.now();
        }
    };

    for (const driver of drivers) {
        const result = scanAgent({
            driver,
            cache: cache.agents[driver.id],
            home,
            now,
            minMtimeMs,
            sweepTtlMs,
            sweepBudgetMs: options.sweepBudgetMs ?? SWEEP_BUDGET_MS,
            checkpoint,
            pricing: options.pricing,
            tailReader,
            windowBytes: options.readWindowBytes,
            accounts: options.accounts,
            discoveredHomes: options.discoveredHomes?.[driver.id],
        });
        parsedFiles += result.parsedFiles;
        recentFiles += result.recentFiles;
        dirty ||= result.dirty;

        // The cache holds a row per event, so an unchanged run must not pay for rewriting it.
        if (dirty) {
            save();
            savedAt = performance.now();
        }
    }

    const overall = emptyAgentTotals();

    // Only the agents scanned on this run may contribute. An unscanned agent still
    // has cached day sums on disk, and reporting those next to freshly refreshed
    // ones would silently mix stale and current figures.
    const scanned = new Set(drivers.map((driver) => driver.id));
    const wantedAccounts = options.accountIds ? new Set(options.accountIds) : undefined;
    // Keyed by agent AND account: the unbound codex row and the unbound grok row
    // are two different piles of money.
    const rows = new Map<string, MonitorAccountSpend>();

    for (const id of AGENT_IDS) {
        if (!scanned.has(id)) {
            continue;
        }

        const totals = agents[id];
        const unique = new Map<string, { event: FileCacheEntry["events"][number]; accountId?: string }>();
        for (const entry of Object.values(cache.agents[id].files)) {
            for (const event of entry.events) {
                const existing = unique.get(event.id);
                if (!existing || (existing.event.sidechain && !event.sidechain)) {
                    unique.set(event.id, { event, accountId: entry.accountId });
                }
            }
        }

        for (const { event, accountId } of unique.values()) {
            const rowId = spendAccountRowId(id, accountId);

            // `--account` restricts the totals too, not just the breakdown: a
            // number labelled "one account" that summed every account would be
            // worse than no number at all. Genesis passes no filter, so its four
            // leaves stay the full sum.
            if (wantedAccounts && !wantedAccounts.has(rowId)) {
                continue;
            }

            const key = `${id}:${rowId}`;
            let row = rows.get(key);

            if (!row) {
                row = newAccountRow(id, rowId, options.accounts ?? []);
                rows.set(key, row);
            }

            {
                const { day } = event;
                const sums = event;
                const windows: MonitorWindow[] = [];

                if (day === todayDate) {
                    windows.push("today");
                }

                if (day === yesterdayDate) {
                    windows.push("yesterday");
                }

                if (day >= weekStart && day <= todayDate) {
                    windows.push("week");
                }

                if (day >= last7dStart && day <= todayDate) {
                    windows.push("last7d");
                }

                for (const window of windows) {
                    addSums(totals[window], sums);
                    addSums(overall[window], sums);
                    addSums(row[window], sums);
                }
            }
        }
    }

    return {
        today: overall.today,
        yesterday: overall.yesterday,
        week: overall.week,
        last7d: overall.last7d,
        todayDate,
        yesterdayDate,
        weekStart,
        last7dStart,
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
