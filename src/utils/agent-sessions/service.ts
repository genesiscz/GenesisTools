import { statSync } from "node:fs";
import { concurrentMap } from "@genesiscz/utils/async";
import { canonicalPath as canonicalRoot } from "@genesiscz/utils/fs/canonical";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { profiler } from "@genesiscz/utils/profile";
import { sourceFingerprint } from "./fingerprint";
import type { ListingFreshness } from "./listing-freshness";
import { haystackMatch } from "./match";
import { validateHistoryFilters } from "./native-match";
import { historyPathUnderRoot, historyProjectMatches } from "./project-scope";
import type { CachedHistoryMetadata, HistoryScopeFacts } from "./repository";
import { historyCandidates, matchSnippets } from "./search-candidates";
import {
    listingIndexSlice,
    listingPassesDate,
    mergeSearchWaves,
    RELEVANCE_MATCH_COUNT_CAP,
    ranksByRelevance,
    relevanceParseCap,
} from "./search-plan";
import { calculateHistoryRelevance } from "./search-rank";
import {
    type HistorySourceMatch,
    historyRecordText,
    matchesHistoryMetadata,
    searchHistorySource,
} from "./search-source";
import { refreshHistoryStatistics } from "./statistics";
import type { HistoryStatisticsRepository } from "./statistics-repository";
import { synchronizeHistory } from "./sync";
import type { HistorySyncRepository } from "./sync-repository";
import type {
    AgentSearchFilters,
    AgentSession,
    HistorySourceRecord,
    NativeHistoryEntry,
    NativeIndexChanges,
    NativeIndexSyncResult,
    NativeSessionReader,
    NativeSessionSource,
    NativeSourceIssue,
} from "./types";

const prof = profiler.scope("agent-sessions");

export interface HistorySearchResult {
    session: AgentSession<string>;
    metadata: CachedHistoryMetadata;
    timestamp: Date;
    matchedEntries: NativeHistoryEntry[];
    contextEntries: NativeHistoryEntry[];
    matchedRecords: HistorySourceRecord[];
    contextRecords: HistorySourceRecord[];
    matchedText?: string;
    relevanceScore: number;
}

export interface HistorySearchResponse {
    results: HistorySearchResult[];
    issues: NativeSourceIssue[];
}

interface MatchedHistorySource {
    source: NativeSessionSource<string>;
    match: HistorySourceMatch;
    revision: string;
}

/** Rows the `newest` top-up reads; wider than asked, because the scope filter runs after the read. */
function topUpReadLimit(newest: number): number {
    return Math.max(20, newest * 4);
}

/**
 * `--since` and `--until` were applied only per RECORD, and only when that record carried a
 * timestamp. Grok records carry none and a metadata match has no record at all, so both flags
 * silently returned everything on the codex and grok doors: `--since 2027-01-01` listed sessions
 * from 2026. A session overlaps the window when it ended at or after `since` and started at or
 * before `until`; `mtime` stands in for a missing end, and for a missing start.
 */
function sessionOverlapsDateRange(metadata: HistoryScopeFacts, filters: AgentSearchFilters): boolean {
    if (!filters.since && !filters.until) {
        return true;
    }

    const started = metadata.firstTimestamp ? new Date(metadata.firstTimestamp) : new Date(metadata.mtime);
    const ended = metadata.lastTimestamp ? new Date(metadata.lastTimestamp) : new Date(metadata.mtime);

    if (filters.since && !Number.isNaN(ended.getTime()) && ended < filters.since) {
        return false;
    }

    return !(filters.until && !Number.isNaN(started.getTime()) && started > filters.until);
}

/** bun:sqlite surfaces contention as SQLITE_BUSY on the error's `code`, and in its message. */
function isDatabaseBusy(error: unknown): boolean {
    if (!(error instanceof Error)) {
        return false;
    }

    const code = "code" in error ? String((error as Error & { code?: unknown }).code) : "";

    return code.includes("SQLITE_BUSY") || /database is locked|database table is locked/i.test(error.message);
}

function metadataInScope(metadata: HistoryScopeFacts, filters: AgentSearchFilters): boolean {
    if ((filters.agentsOnly && !metadata.isSubagent) || (filters.excludeAgents && metadata.isSubagent)) {
        return false;
    }

    if (!sessionOverlapsDateRange(metadata, filters)) {
        return false;
    }

    if (!filters.all && filters.cwd && metadata.cwd !== filters.cwd) {
        return false;
    }

    if (
        !filters.all &&
        filters.project &&
        !historyProjectMatches({
            providerId: metadata.providerId,
            project: metadata.project,
            projectDirectory: metadata.projectDirectory,
            requested: filters.project,
        })
    ) {
        return false;
    }

    if (
        filters.sourceRoots &&
        !filters.sourceRoots.some((root) => root === metadata.root || historyPathUnderRoot(metadata.filePath, root))
    ) {
        return false;
    }

    return !filters.excludeSessions?.some(
        (id) => id === metadata.sessionId || id === metadata.nativeId || id === metadata.sourceKey
    );
}

/**
 * A row with nothing to call itself still needs a name a human can read.
 *
 * The native id is the honest last resort, and for most providers it is a short id. A Claude
 * SUBAGENT's native id is its whole project-relative path, so an untitled subagent rendered as
 * 120 characters of directory in every table, picker and menu-bar row. Its last segment is the
 * agent's own name, which is the part that identifies it; the whole path stays in `sessionId`,
 * which is what identity is actually for.
 */
export function fallbackTitle(metadata: {
    customTitle?: string | null;
    summary?: string | null;
    firstPrompt?: string | null;
    nativeId?: string | null;
}): string {
    const named = metadata.customTitle ?? metadata.summary ?? metadata.firstPrompt;

    if (named) {
        return named;
    }

    if (!metadata.nativeId) {
        return "";
    }

    return metadata.nativeId.split("/").filter(Boolean).pop() ?? metadata.nativeId;
}

function resultFromMetadata(metadata: CachedHistoryMetadata, kind: string): HistorySearchResult {
    const timestamp = metadata.firstTimestamp ? new Date(metadata.firstTimestamp) : new Date(metadata.mtime);
    return {
        session: {
            kind,
            sessionId: metadata.nativeId ?? metadata.sessionId ?? metadata.filePath,
            cwd: metadata.cwd ?? "",
            title: fallbackTitle(metadata),
            summary: metadata.summary ?? undefined,
            prompt: metadata.firstPrompt ?? undefined,
            mtime: new Date(metadata.mtime),
            createdAt: timestamp,
            filePath: metadata.filePath,
            project: metadata.project ?? undefined,
            projectDirectory: metadata.projectDirectory ?? undefined,
            sourceHome: metadata.sourceHome ?? undefined,
            sourceKey: metadata.sourceKey,
            archived: metadata.archived,
            isSubagent: metadata.isSubagent,
            gitBranch: metadata.gitBranch ?? undefined,
        },
        metadata,
        timestamp,
        matchedEntries: [],
        contextEntries: [],
        matchedRecords: [],
        contextRecords: [],
        relevanceScore: 0,
    };
}

/** When a catalog read refreshes the index first (see `HistoryService.catalog`). */
export interface CatalogRefreshOptions {
    maxDiscoveryAgeMs?: number;
    refresh?: boolean;
}

/** SQL's `COALESCE(first_timestamp, '') DESC`, as the repository sorts an unlimited listing. */
function byFirstTimestampDesc(a: CachedHistoryMetadata, b: CachedHistoryMetadata): number {
    const left = a.firstTimestamp ?? "";
    const right = b.firstTimestamp ?? "";
    if (left === right) {
        return 0;
    }

    return left < right ? 1 : -1;
}

/** The newest file modification first. */
function byMtimeDesc(a: CachedHistoryMetadata, b: CachedHistoryMetadata): number {
    return b.mtime - a.mtime;
}

/** The newest-first comparator of each `catalogOrder`, for rows merged after the repository sorted them. */
const CATALOG_ORDER: Record<
    NonNullable<AgentSearchFilters["catalogOrder"]>,
    (a: CachedHistoryMetadata, b: CachedHistoryMetadata) => number
> = {
    firstTimestamp: byFirstTimestampDesc,
    mtime: byMtimeDesc,
};

/** One provider-independent query path. The owner supplies an initialized canonical repository. */
/**
 * The listing refreshes of the default index (the services with a `freshness` marker) running in this process, by
 * the marker's scope key. Only a caller that tolerates a recent refresh (`maxDiscoveryAgeMs`) joins one; a caller
 * without it refreshes for itself, as before.
 */
const refreshesInFlight = new Map<string, Promise<{ report: NativeIndexSyncResult; reindexed: boolean }>>();

export class HistoryService {
    constructor(
        private readonly options: {
            providerId: string;
            reader: NativeSessionReader<string>;
            repository: HistorySyncRepository;
            statistics?: HistoryStatisticsRepository;
            roots: string[];
            now?: () => Date;
            /** Lets `catalog({ maxDiscoveryAgeMs })` reuse another process's recent refresh. */
            freshness?: ListingFreshness;
        }
    ) {}

    sync(options: { rebuild?: boolean; signal?: AbortSignal } = {}) {
        return synchronizeHistory({ ...this.options, ...options });
    }

    status() {
        return this.options.repository.status(this.options.providerId);
    }

    async detail(sessionId: string, signal?: AbortSignal): Promise<HistorySearchResponse> {
        signal?.throwIfAborted();
        const { providerId, reader, repository } = this.options;
        const synchronized = await synchronizeHistory({ ...this.options, signal });
        const issues = [...synchronized.report.issues];
        const metadata = repository.metadata.getMetadataBySessionId({ providerId, sessionId });

        if (!metadata) {
            return { results: [], issues };
        }

        const candidates = synchronized.sources.filter((source) => source.filePath === metadata.filePath);
        const source =
            candidates.length === 1
                ? candidates[0]
                : candidates.find((candidate) => candidate.metadata?.sessionId === metadata.nativeId);

        if (!source) {
            issues.push({ path: metadata.filePath, message: "Indexed history source is unavailable" });
            return { results: [], issues };
        }

        const snapshot = sourceFingerprint({
            source,
            parserVersion: reader.parserVersion,
            fullMetadataSnapshot: true,
        });
        const records: HistorySourceRecord[] = [];

        for await (const record of reader.scan(source, {
            signal,
            onIssue: (issue) => issues.push(issue),
        })) {
            records.push(record);
        }

        signal?.throwIfAborted();
        if (
            sourceFingerprint({ source, parserVersion: reader.parserVersion, fullMetadataSnapshot: true }) !== snapshot
        ) {
            issues.push({ path: source.filePath, message: "Source changed during detail read; retry the request" });
            return { results: [], issues };
        }

        const result = resultFromMetadata(metadata, reader.kind);
        result.matchedRecords = records;
        result.matchedEntries = records.flatMap((record) => record.entries);
        result.matchedText = result.matchedEntries[0]
            ? historyRecordText(result.matchedEntries).slice(0, 1200)
            : undefined;
        return { results: [result], issues };
    }

    refreshStatistics(
        options: {
            force?: boolean;
            signal?: AbortSignal;
            onProgress?: (processed: number, total: number, firstDate?: string) => void;
        } = {}
    ) {
        if (!this.options.statistics) {
            throw new Error("Statistics repository is not configured for this history service");
        }

        return refreshHistoryStatistics({ ...this.options, ...options, statistics: this.options.statistics });
    }

    private async hydrateMatch(options: {
        candidate: MatchedHistorySource;
        filters: AgentSearchFilters;
        issues: NativeSourceIssue[];
    }): Promise<HistorySearchResult | undefined> {
        const { candidate, filters, issues } = options;
        const { reader } = this.options;
        filters.signal?.throwIfAborted();

        try {
            const locators = [...new Set([...candidate.match.matchedLocators, ...candidate.match.contextLocators])];
            const selected = new Map(candidate.match.selectedRecords.map((record) => [record.locator, record]));
            const canReuse = locators.every((locator) => selected.has(locator));
            const hydrated = canReuse
                ? { records: candidate.match.selectedRecords, issues: [], complete: true }
                : locators.length
                  ? await reader.readRecords(candidate.source, { locators, signal: filters.signal })
                  : { records: [], issues: [], complete: true };
            issues.push(...hydrated.issues);

            if (
                !hydrated.complete ||
                sourceFingerprint({
                    source: candidate.source,
                    parserVersion: reader.parserVersion,
                    fullMetadataSnapshot: true,
                }) !== candidate.revision
            ) {
                issues.push({
                    path: candidate.source.filePath,
                    message: "Source changed or became unreadable during search; retry to refresh results",
                });
                return;
            }

            const available = new Set(hydrated.records.map((record) => record.locator));

            if (locators.some((locator) => !available.has(locator))) {
                issues.push({
                    path: candidate.source.filePath,
                    message: "Selected source records are no longer available",
                });
                return;
            }

            const matched = new Set(candidate.match.matchedLocators);
            const context = new Set(candidate.match.contextLocators);
            const result = resultFromMetadata(candidate.match.metadata, reader.kind);
            result.timestamp = candidate.match.timestamp;
            result.session.createdAt = result.timestamp;
            result.session.mtime = new Date(statSync(candidate.source.filePath).mtimeMs);
            result.matchedRecords = hydrated.records.filter((record) => matched.has(record.locator));
            result.contextRecords = hydrated.records.filter((record) => context.has(record.locator));
            result.matchedEntries = result.matchedRecords.flatMap((record) => record.entries);
            result.contextEntries = result.contextRecords.flatMap((record) => record.entries);
            result.relevanceScore = candidate.match.relevanceScore;
            result.matchedText = candidate.match.matchedText;
            return result;
        } catch (error) {
            filters.signal?.throwIfAborted();
            issues.push({
                path: candidate.source.filePath,
                message: error instanceof Error ? error.message.slice(0, 300) : "Source hydration failed",
            });
            return;
        }
    }

    private async refreshListing(filters: AgentSearchFilters) {
        validateHistoryFilters(filters);
        const scope = {
            agentsOnly: filters.agentsOnly,
            excludeAgents: filters.excludeAgents,
            project: filters.project,
            filePaths: filters.filePaths,
            signal: filters.signal,
        };
        // Read BEFORE the walk: `synchronizeHistory` reuses this walk for its write pass only
        // when `begin` claims exactly one more than this, which proves no other writer
        // reserved a generation in between.
        const discoveryGeneration = this.options.repository.generation(this.options.providerId);
        const discovery = await this.options.reader.discover(this.options.roots, scope);
        const paths = filters.filePaths === undefined ? undefined : new Set(filters.filePaths.map(canonicalRoot));
        const sources = paths ? discovery.sources.filter((source) => paths.has(source.filePath)) : discovery.sources;
        const candidates = await historyCandidates({ sources, filters: { signal: filters.signal } });
        // A windowed listing refreshes the window and its top-up only; everything older is read
        // as indexed. Old sessions do not change, and refreshing all of them was the cost.
        const sorted = listingIndexSlice(candidates);
        const windowed =
            filters.mtimeFrom === undefined
                ? sorted
                : sorted.filter(
                      (candidate, index) => candidate.mtime >= (filters.mtimeFrom ?? 0) || index < (filters.newest ?? 0)
                  );
        const selected = filters.limit == null ? windowed : windowed.slice(0, Math.max(20, filters.limit * 4));
        return synchronizeHistory({
            ...this.options,
            discovery,
            discoveryGeneration,
            scope,
            signal: filters.signal,
            metadataSources: new Set(selected.map((candidate) => candidate.source.filePath)),
            pruneFrom: filters.mtimeFrom,
            pruneNewest: filters.newest ? topUpReadLimit(filters.newest) : undefined,
        });
    }

    /**
     * The listing catalog: refresh the metadata a listing will read, then read it.
     *
     * `maxDiscoveryAgeMs` skips the refresh when the same scope was refreshed that recently by any
     * process, and reads the index as it is. A source that changed since can then lag by up to that
     * long; a brand-new session appears once the next refresh runs. `refresh: false` never refreshes,
     * for a diagnostic, which must not write the index.
     */
    async catalog(filters: AgentSearchFilters = {}, options: CatalogRefreshOptions = {}) {
        const { scope, synchronized } = await this.refreshCatalog(filters, options);
        return { metadata: this.readCatalog(scope), report: synchronized.report, reindexed: synchronized.reindexed };
    }

    /**
     * How many sessions the catalog scope holds, sub-agents included, so a caller that prints counts does not read
     * every row to count them. The same scope as `catalog`, without the agent flags and without the limit; the
     * options are `catalog`'s too, so a caller that has just listed passes `refresh: false` and reads the index the
     * listing refreshed.
     */
    async catalogCounts(
        filters: AgentSearchFilters = {},
        options: CatalogRefreshOptions = {}
    ): Promise<{ total: number; subagents: number }> {
        const unbounded = { ...filters, excludeAgents: undefined, agentsOnly: undefined, limit: undefined };
        const { scope } = await this.refreshCatalog(unbounded, options);
        return this.countCatalog(scope);
    }

    /**
     * The rows `readCatalog` returns for a scope without agent flags or a limit, counted without hydrating them.
     * SQLite counts the rows whose recorded root is a scope root; only the rest (a root recorded elsewhere or not at
     * all) and the bounded top-up are read, as their scope facts alone, and tested by the same `metadataInScope`. A
     * scope with `since` or `until` tests every row that way: its dates are parsed as `Date` parses them, which
     * SQLite's date functions do not match for every text a row may hold.
     */
    private countCatalog(filters: AgentSearchFilters): { total: number; subagents: number } {
        const roots = (filters.sourceRoots ?? this.options.roots).map(canonicalRoot);
        const scoped = { ...filters, excludeAgents: undefined, agentsOnly: undefined, sourceRoots: roots };
        const { repository, providerId } = this.options;
        const query = {
            providerId,
            mtimeFrom: filters.mtimeFrom,
            filePaths: filters.filePaths,
            cwd: !filters.all && filters.cwd ? filters.cwd : undefined,
            project: !filters.all && filters.project ? filters.project : undefined,
            excludeSessions: filters.excludeSessions,
        };
        const counts = { total: 0, subagents: 0 };
        const add = (rows: HistoryScopeFacts[]) => {
            for (const row of rows) {
                counts.total++;
                counts.subagents += row.isSubagent ? 1 : 0;
            }
        };
        const inScope = (row: HistoryScopeFacts) => metadataInScope(row, scoped);

        if (filters.since || filters.until) {
            add(repository.metadata.listScopeFacts(query).filter(inScope));
        } else {
            const counted = repository.metadata.countMetadata({ ...query, roots });
            counts.total += counted.total;
            counts.subagents += counted.subagents;
            add(repository.metadata.listScopeFacts({ ...query, outsideRoots: roots }).filter(inScope));
        }

        if (filters.mtimeFrom !== undefined && filters.newest) {
            // `readCatalog`'s top-up: the same newest rows by mtime, the in-scope ones the window above did not hold.
            const from = filters.mtimeFrom;
            const newest = repository.metadata.listScopeFacts({
                providerId,
                filePaths: filters.filePaths,
                limit: topUpReadLimit(filters.newest),
            });
            add(newest.filter((row) => row.mtime < from && inScope(row)).slice(0, filters.newest));
        }

        return counts;
    }

    private async refreshCatalog(
        filters: AgentSearchFilters,
        options: CatalogRefreshOptions
    ): Promise<{ scope: AgentSearchFilters; synchronized: { report: NativeIndexChanges; reindexed: boolean } }> {
        const logicalPaths = filters.filePaths;
        if (filters.filePaths !== undefined) {
            filters = { ...filters, filePaths: filters.filePaths.map(canonicalRoot) };
        }

        const { freshness } = this.options;
        // A rolling cutoff moves on every poll. Group windows by their age in hours, and refresh
        // an extra two hours so every cutoff in the same group is covered by that refresh.
        const hour = 60 * 60 * 1_000;
        const now = this.options.now?.().getTime() ?? Date.now();
        const windowHours = filters.mtimeFrom === undefined ? null : Math.floor((now - filters.mtimeFrom) / hour);
        const refreshFrom = windowHours === null ? undefined : now - (windowHours + 2) * hour;
        const freshnessKey = SafeJSON.stringify([
            this.options.providerId,
            Boolean(filters.excludeAgents),
            Boolean(filters.agentsOnly),
            filters.project ?? null,
            windowHours,
            filters.newest ?? null,
            filters.limit ?? null,
            this.options.roots,
            ...(filters.filePaths === undefined ? [] : [[...filters.filePaths].sort()]),
        ]);
        const age = options.maxDiscoveryAgeMs === undefined ? null : (freshness?.age(freshnessKey) ?? null);
        const recent =
            age !== null && age >= 0 && options.maxDiscoveryAgeMs !== undefined && age < options.maxDiscoveryAgeMs;
        let synchronized: { report: NativeIndexChanges; reindexed: boolean };
        const running =
            freshness && options.maxDiscoveryAgeMs !== undefined && options.maxDiscoveryAgeMs > 0
                ? refreshesInFlight.get(freshnessKey)
                : undefined;

        if (recent || options.refresh === false || filters.filePaths?.length === 0) {
            logger.trace(
                { provider: this.options.providerId, ageMs: age === null ? null : Math.round(age) },
                recent ? "[history] listing reuses a recent refresh" : "[history] listing reads the index unrefreshed"
            );
            synchronized = {
                report: {
                    issues: this.options.repository.issues(this.options.providerId),
                    parsed: 0,
                    unchanged: 0,
                    removed: 0,
                },
                reindexed: false,
            };
        } else if (running) {
            // A caller that accepts a refresh this recent accepts one that is running: it finishes now, and the
            // freshness marker it writes would have served this caller a moment later anyway. The widget's full
            // refresh asked the same Claude listing twice at once (its own listing and the agents tree's parents),
            // and both refreshed it: two walks and two reads of every changed transcript (2026-10-30).
            logger.trace({ provider: this.options.providerId }, "[history] listing joins a refresh in flight");
            synchronized = await running;
        } else {
            const refresh = this.refreshListing({ ...filters, mtimeFrom: refreshFrom, filePaths: logicalPaths });
            if (freshness) {
                refreshesInFlight.set(freshnessKey, refresh);
            }

            try {
                synchronized = await refresh;
                freshness?.touch(freshnessKey);
            } finally {
                if (refreshesInFlight.get(freshnessKey) === refresh) {
                    refreshesInFlight.delete(freshnessKey);
                }
            }
        }

        return { scope: filters, synchronized };
    }

    /**
     * The indexed rows of a catalog scope, newest first by `catalogOrder` (`firstTimestamp` by default): the agent
     * flags and the project, date and root filters apply to each row, and `limit` cuts after the sort.
     */
    private readCatalog(filters: AgentSearchFilters): CachedHistoryMetadata[] {
        const scoped = { ...filters, sourceRoots: (filters.sourceRoots ?? this.options.roots).map(canonicalRoot) };
        const { repository, providerId } = this.options;
        const inScope = (entry: CachedHistoryMetadata) => metadataInScope(entry, scoped);
        const orderBy = filters.catalogOrder ?? "firstTimestamp";
        const metadata = repository.metadata
            .listMetadata({
                providerId,
                orderBy,
                mtimeFrom: filters.mtimeFrom,
                filePaths: filters.filePaths,
                parentNativeIds: filters.parentNativeIds,
                withUserText: false,
            })
            .filter(inScope);

        if (filters.mtimeFrom !== undefined && filters.newest) {
            // The top-up: the newest rows by mtime whatever their age, read with a bound instead
            // of the whole table.
            const seen = new Set(metadata.map((entry) => entry.sourceKey));
            const newest = repository.metadata
                .listMetadata({
                    providerId,
                    orderBy: "mtime",
                    limit: topUpReadLimit(filters.newest),
                    filePaths: filters.filePaths,
                    parentNativeIds: filters.parentNativeIds,
                    withUserText: false,
                })
                .filter((entry) => inScope(entry) && !seen.has(entry.sourceKey))
                .slice(0, filters.newest);
            metadata.push(...newest);
            metadata.sort(CATALOG_ORDER[orderBy]);
        }

        return filters.limit == null ? metadata : metadata.slice(0, Math.max(0, filters.limit));
    }

    /** How many indexed sessions still carry the pre-index identity the migration synthesized. */
    unresolvedIdentities(): number {
        return this.options.repository.metadata.unresolvedIdentityCount(this.options.providerId);
    }

    /** Cached inspection deliberately performs no discovery, parsing, migration or writes. */
    cached(filters: AgentSearchFilters = {}): HistorySearchResponse {
        return this.queryCached({ filters });
    }

    private queryCached(options: {
        filters: AgentSearchFilters;
        overrides?: Map<string, CachedHistoryMetadata>;
        excludedKeys?: Set<string>;
    }): HistorySearchResponse {
        const { filters } = options;
        validateHistoryFilters(filters);

        if (filters.limit === 0) {
            return { results: [], issues: [] };
        }

        const scoped = { ...filters, sourceRoots: (filters.sourceRoots ?? this.options.roots).map(canonicalRoot) };
        const results: HistorySearchResult[] = [];

        for (const cached of this.options.repository.metadata.listMetadata({ providerId: this.options.providerId })) {
            const metadata = options.overrides?.get(cached.sourceKey) ?? cached;
            if (options.excludedKeys?.has(metadata.sourceKey) || !metadataInScope(metadata, scoped)) {
                continue;
            }

            if (filters.titledOnly && !metadata.summary && !metadata.customTitle) {
                continue;
            }

            const result = resultFromMetadata(metadata, this.options.reader.kind);
            const hasDate = !filters.summaryOnly || metadata.firstTimestamp !== null;

            if (filters.summaryOnly && !metadata.firstTimestamp) {
                result.timestamp = this.options.now?.() ?? new Date();
            }

            if (
                hasDate &&
                (!listingPassesDate(result.timestamp, filters) ||
                    (filters.conversationDate && result.timestamp < filters.conversationDate) ||
                    (filters.conversationDateUntil && result.timestamp > filters.conversationDateUntil))
            ) {
                continue;
            }

            if (!filters.query) {
                results.push(result);
                continue;
            }

            const text = [metadata.customTitle, metadata.summary, metadata.firstPrompt, metadata.allUserText]
                .filter(Boolean)
                .join(" ");

            if (filters.query && !haystackMatch(text, filters.query, filters)) {
                continue;
            }

            if (filters.accepts && !filters.accepts(text)) {
                continue;
            }

            result.matchedText = text.slice(0, filters.matchedChars ?? 1200);
            result.relevanceScore = calculateHistoryRelevance({
                query: filters.query ?? "",
                summary: metadata.summary ?? undefined,
                customTitle: metadata.customTitle ?? undefined,
                firstUserMessage: metadata.firstPrompt ?? undefined,
                allText: text,
                timestamp: result.timestamp,
                now: this.options.now?.(),
            });
            results.push(result);
        }

        if (filters.summaryOnly) {
            results.sort((left, right) =>
                filters.sortByRelevance
                    ? right.relevanceScore - left.relevanceScore
                    : right.session.mtime.getTime() - left.session.mtime.getTime()
            );
            return { results: filters.limit === undefined ? results : results.slice(0, filters.limit), issues: [] };
        }

        return {
            results: mergeSearchWaves(
                results.filter((result) => !result.session.isSubagent),
                results.filter((result) => result.session.isSubagent),
                {
                    limit: filters.limit,
                    sortByRelevance: ranksByRelevance(filters),
                }
            ),
            issues: [],
        };
    }

    /**
     * The discovered sources a content search still has to read, judged from the index.
     *
     * A project or date scope used to be applied only after ripgrep had read every transcript of
     * every project, so `claude history <query>` inside one project read 12.6 GB to keep 5 GB.
     * A source is dropped only when the index proves a later gate would drop it: no row for its
     * file passes `scope`, and its fingerprint still equals the revision the sync compares, so the
     * sync would not rewrite those rows first. A source that is unindexed, changed, or shares its
     * file with another stays.
     */
    private indexScopedSources(options: {
        sources: NativeSessionSource<string>[];
        scope: AgentSearchFilters;
    }): NativeSessionSource<string>[] {
        const { sources, scope } = options;
        const { reader, repository, providerId } = this.options;

        if (
            !(scope.project && !scope.all) &&
            !(scope.cwd && !scope.all) &&
            !scope.since &&
            !scope.until &&
            !scope.excludeSessions?.length
        ) {
            return sources;
        }

        const indexed = new Set<string>();
        const inScope = new Set<string>();

        for (const metadata of repository.metadata.listMetadata({ providerId, withUserText: false })) {
            indexed.add(metadata.filePath);

            if (metadataInScope(metadata, scope)) {
                inScope.add(metadata.filePath);
            }
        }

        const revisions = new Map<string, Array<string | null>>();

        for (const snapshot of repository.sources(providerId)) {
            const group = revisions.get(snapshot.filePath) ?? [];
            group.push(snapshot.metadataRevision);
            revisions.set(snapshot.filePath, group);
        }

        const multiplicity = new Map<string, number>();

        for (const source of sources) {
            multiplicity.set(source.filePath, (multiplicity.get(source.filePath) ?? 0) + 1);
        }

        const kept = sources.filter((source) => {
            const revision = revisions.get(source.filePath);

            if (
                inScope.has(source.filePath) ||
                !indexed.has(source.filePath) ||
                source.kind !== reader.kind ||
                revision?.length !== 1 ||
                multiplicity.get(source.filePath) !== 1
            ) {
                return true;
            }

            try {
                return revision[0] !== sourceFingerprint({ source, parserVersion: reader.parserVersion });
            } catch (error) {
                logger.debug({ error, path: source.filePath }, "Scope pre-check could not fingerprint a source");
                return true;
            }
        });

        logger.debug({ providerId, discovered: sources.length, kept: kept.length }, "History search scope pre-check");
        return kept;
    }

    private async searchSummaries(options: {
        filters: AgentSearchFilters;
        sources: NativeSessionSource<string>[];
        issues: NativeSourceIssue[];
    }): Promise<HistorySearchResponse> {
        const { filters, issues } = options;
        const { reader, repository, providerId } = this.options;
        const bounded = repository.metadata.listMetadata({ providerId, boundedOnly: true });
        const overrides = new Map<string, CachedHistoryMetadata>();
        const excludedKeys = new Set<string>();
        const sourceByPath = new Map<string, NativeSessionSource<string>[]>();

        for (const source of options.sources) {
            const group = sourceByPath.get(source.filePath) ?? [];
            group.push(source);
            sourceByPath.set(source.filePath, group);
        }

        const scoped = { ...filters, sourceRoots: (filters.sourceRoots ?? this.options.roots).map(canonicalRoot) };
        for (const cached of bounded) {
            if (
                !metadataInScope(cached, scoped) ||
                !(cached.storageTruncatedFields ?? cached.boundedFields).some((field) =>
                    ["customTitle", "summary", "firstPrompt", "allUserText"].includes(field)
                )
            ) {
                continue;
            }

            filters.signal?.throwIfAborted();
            const sources = sourceByPath.get(cached.filePath) ?? [];
            const source =
                sources.length === 1
                    ? sources[0]
                    : sources.find((candidate) => candidate.metadata?.sessionId === cached.nativeId);

            if (!source) {
                continue;
            }

            try {
                const revision = sourceFingerprint({
                    source,
                    parserVersion: reader.parserVersion,
                    fullMetadataSnapshot: true,
                });
                const full = await reader.readMetadata(source, { signal: filters.signal, fullSummaryFields: true });
                issues.push(...full.issues);
                filters.signal?.throwIfAborted();

                if (!full.complete || !full.metadata) {
                    continue;
                }

                if (
                    full.metadata.nativeId !== cached.nativeId ||
                    sourceFingerprint({ source, parserVersion: reader.parserVersion, fullMetadataSnapshot: true }) !==
                        revision
                ) {
                    excludedKeys.add(cached.sourceKey);
                    issues.push({
                        path: source.filePath,
                        message: "Source changed during summary lookup; retry to refresh results",
                    });
                    continue;
                }

                overrides.set(cached.sourceKey, { ...cached, ...full.metadata, sourceHome: cached.sourceHome });
            } catch (error) {
                filters.signal?.throwIfAborted();
                issues.push({
                    path: cached.filePath,
                    message: error instanceof Error ? error.message.slice(0, 300) : "Full summary fields unavailable",
                });
            }
        }

        return { ...this.queryCached({ filters, overrides, excludedKeys }), issues };
    }

    async search(filters: AgentSearchFilters = {}): Promise<HistorySearchResponse> {
        validateHistoryFilters(filters);
        filters.signal?.throwIfAborted();

        if (filters.limit === 0) {
            return { results: [], issues: [] };
        }

        const { reader, repository, providerId } = this.options;
        const restricted = Boolean(
            filters.file || filters.files?.some(Boolean) || filters.tool || filters.commitHash || filters.commitMessage
        );
        // A plain listing has nothing to match inside a transcript, so it is answered from
        // metadata exactly as the previous engine's listing shortcut did. Hydrating every record
        // instead turned `claude history --limit 5 --format json` from about 2 KB into 34 MB.
        const metadataOnly = (filters.summaryOnly || !filters.query) && !restricted;

        if (metadataOnly && !filters.query) {
            // Only the report is wanted here; going through catalog() built and filtered every
            // cached metadata row just to throw it away, and then queryCached read the same
            // table a second time (342 ms of the 684 ms this path spent on 12,029 rows).
            //
            // A refresh takes a write lock. Base never did on a warm index, so where base returned
            // results under contention this failed outright with `database is locked` after the
            // 5 s busy timeout. Stale results with a notice beat both that and a longer hang.
            try {
                const refreshed = await this.refreshListing(filters);
                return { ...this.cached(filters), issues: refreshed.report.issues };
            } catch (error) {
                if (!isDatabaseBusy(error)) {
                    throw error;
                }

                logger.warn({ error }, "History index is busy; serving the cached listing");
                return {
                    ...this.cached(filters),
                    issues: [
                        {
                            path: this.options.roots[0] ?? "",
                            message: "History index is busy; these results may be stale",
                        },
                    ],
                };
            }
        }

        const scope = { agentsOnly: filters.agentsOnly, excludeAgents: filters.excludeAgents, signal: filters.signal };
        // Read BEFORE the walk; see `refreshListing`.
        const discoveryGeneration = this.options.repository.generation(this.options.providerId);
        const discovery = await prof.measureAsync("search.discover", () => reader.discover(this.options.roots, scope));
        const scoped = { ...filters, sourceRoots: (filters.sourceRoots ?? this.options.roots).map(canonicalRoot) };
        // What a metadata row is tested against before any scan; cwd and exclusions wait for the
        // record metadata the scan produces.
        const rowScope = { ...scoped, cwd: undefined, excludeSessions: undefined };
        // When the scan cannot move a session's cwd or id, the whole scope can prune before
        // ripgrep. Only in time order: a relevance search sets its parse cap over every row-scope
        // candidate, so dropping one there would let another into the capped set.
        const pruneScope = reader.scanKeepsMetadata && !ranksByRelevance(filters) ? scoped : rowScope;
        const searchable = metadataOnly
            ? discovery.sources
            : prof.measure("search.index-scope", () =>
                  this.indexScopedSources({ sources: discovery.sources, scope: pruneScope })
              );
        // Every hit here needs a matching record, unless the reader may match on metadata, a commit
        // message decides alone, or the candidates ARE the results; only then may ripgrep demand
        // one line that can hold the query words together.
        const sameLine =
            Boolean(reader.lineLocalRecords) &&
            !filters.candidatesOnly &&
            !filters.commitMessage &&
            !(reader.searchMetadata && !restricted);
        const rawCandidates = metadataOnly
            ? undefined
            : await prof.measureAsync("search.candidates", () =>
                  historyCandidates({ sources: searchable, filters, sameLine })
              );
        const rawSources = new Set(rawCandidates?.map((candidate) => candidate.source.filePath));
        const contentCandidates =
            !metadataOnly && reader.searchMetadata && !restricted
                ? await prof.measureAsync("search.candidates-content", () =>
                      historyCandidates({ sources: searchable, filters: { signal: filters.signal } })
                  )
                : rawCandidates;
        const synchronized = await prof.measureAsync("search.sync", () =>
            synchronizeHistory({
                ...this.options,
                signal: filters.signal,
                scope,
                discovery,
                discoveryGeneration,
                metadataSources: contentCandidates
                    ? new Set(contentCandidates.map((candidate) => candidate.source.filePath))
                    : undefined,
            })
        );
        const issues = [...synchronized.report.issues];
        const freshSources = new Map<string, NativeSessionSource<string>[]>();

        if (synchronized.sources !== discovery.sources) {
            for (const source of synchronized.sources) {
                const group = freshSources.get(source.filePath) ?? [];
                group.push(source);
                freshSources.set(source.filePath, group);
            }
        }

        const refreshedCandidates =
            synchronized.sources === discovery.sources
                ? contentCandidates
                : contentCandidates?.flatMap((candidate) => {
                      const group = freshSources.get(candidate.source.filePath) ?? [];
                      const source =
                          group.length === 1
                              ? group[0]
                              : group.find(
                                    (source) => source.metadata?.sessionId === candidate.source.metadata?.sessionId
                                );
                      return source ? [{ ...candidate, source }] : [];
                  });

        if (filters.summaryOnly && !restricted) {
            return this.searchSummaries({ filters, sources: synchronized.sources, issues });
        }

        const byPath = new Map<string, CachedHistoryMetadata[]>();
        const lazyMetadata =
            !ranksByRelevance(filters) &&
            !reader.searchMetadata &&
            refreshedCandidates?.every((candidate) => candidate.source.metadata?.isSubagent !== undefined);

        const listed = prof.measure("search.metadata", () =>
            repository.metadata.listMetadata({
                providerId,
                filePaths: lazyMetadata
                    ? []
                    : (refreshedCandidates?.map((candidate) => candidate.source.filePath) ?? []),
            })
        );

        for (const metadata of listed) {
            if (!metadataInScope(metadata, rowScope)) {
                continue;
            }

            const group = byPath.get(metadata.filePath) ?? [];
            group.push(metadata);
            byPath.set(metadata.filePath, group);
        }

        const metadataFor = (source: NativeSessionSource<string>) => {
            let metadata = byPath.get(source.filePath);
            if (metadata === undefined && lazyMetadata) {
                metadata = repository.metadata
                    .listMetadata({ providerId, filePath: source.filePath })
                    .filter((row) => metadataInScope(row, rowScope));
                byPath.set(source.filePath, metadata);
            }
            return metadata ?? [];
        };

        const matches: MatchedHistorySource[] = [];
        const results: HistorySearchResult[] = [];

        const candidates = (refreshedCandidates ?? []).filter((candidate) => {
            if (lazyMetadata) {
                return rawSources.has(candidate.source.filePath);
            }
            const metadata = byPath.get(candidate.source.filePath);
            return (
                metadata &&
                (rawSources.has(candidate.source.filePath) ||
                    metadata.some((entry) => matchesHistoryMetadata(entry, filters)))
            );
        });
        const relevance = ranksByRelevance(filters);
        /**
         * The wave loop below breaks once it has `limit` results, so the scan order has to be the
         * order the results are presented in — `mergeSearchWaves` sorts by the SESSION timestamp,
         * not the file mtime. Those two agree on the live index to 100 of 100 at the top and first
         * diverge around 300, but a file touched long after its last message breaks it outright:
         * with a limit of 1 the scan returned the stale session and never looked at the newer one.
         *
         * The session's own last timestamp is also an upper bound on any match inside it, so
         * ordering by it cannot put a candidate behind one it should outrank. `mtime` remains the
         * fallback for a source with no recorded timestamps at all.
         */
        // `byPath` is empty on the lazy path — `listMetadata` returns nothing for an empty
        // `filePaths`, which is how a Claude search avoids loading the whole corpus's metadata. So
        // read the timestamps for the CANDIDATES only: one query, already narrowed by ripgrep,
        // which is a different and much smaller thing than the load the lazy path exists to avoid.
        // The eager path already holds those very rows in `byPath`, and re-asking for them ran the
        // identical `json_each` query and re-decoded every bounded field array to read one stamp.
        const candidateOrderTimes = new Map<string, number>();
        const recordOrderTime = (metadata: CachedHistoryMetadata) => {
            const recorded = metadata.lastTimestamp ?? metadata.firstTimestamp;
            const parsed = recorded ? Date.parse(recorded) : Number.NaN;

            if (!Number.isNaN(parsed)) {
                candidateOrderTimes.set(metadata.filePath, parsed);
            }
        };

        if (candidates.length > 0 && lazyMetadata) {
            const ordered = prof.measure("search.order-metadata", () =>
                repository.metadata.listMetadata({
                    providerId,
                    filePaths: candidates.map((candidate) => candidate.source.filePath),
                })
            );

            for (const metadata of ordered) {
                recordOrderTime(metadata);
            }
        } else {
            for (const candidate of candidates) {
                for (const metadata of byPath.get(candidate.source.filePath) ?? []) {
                    recordOrderTime(metadata);
                }
            }
        }

        // mtime stays the tiebreak, not the key: sessions that share a timestamp still need a
        // deterministic order, which is what `search-concurrency.test.ts` pins with twelve
        // identically-stamped fixtures.
        const candidateOrderKey = (candidate: (typeof candidates)[number]): number =>
            candidateOrderTimes.get(candidate.source.filePath) ?? candidate.mtime;
        candidates.sort((left, right) =>
            relevance
                ? Math.min(right.matchCount, RELEVANCE_MATCH_COUNT_CAP) -
                      Math.min(left.matchCount, RELEVANCE_MATCH_COUNT_CAP) ||
                  candidateOrderKey(right) - candidateOrderKey(left) ||
                  right.mtime - left.mtime
                : Number(Boolean(left.source.metadata?.isSubagent)) -
                      Number(Boolean(right.source.metadata?.isSubagent)) ||
                  candidateOrderKey(right) - candidateOrderKey(left) ||
                  right.mtime - left.mtime
        );
        const isAgent = (source: NativeSessionSource<string>) =>
            source.metadata?.isSubagent ?? byPath.get(source.filePath)?.[0]?.isSubagent ?? false;
        const mains = candidates.filter((candidate) => !isAgent(candidate.source));
        const agents = candidates.filter((candidate) => isAgent(candidate.source));
        const planned = relevance
            ? mains
                  .slice(0, relevanceParseCap(mains.length, filters.limit))
                  .concat(agents.slice(0, relevanceParseCap(agents.length, filters.limit)))
            : mains.concat(agents);

        // A resume picker needs to know WHICH sessions mention the query, and ripgrep has just
        // answered that. Parsing every candidate transcript to place the matches cost 12 s for
        // eleven large sessions (4 s of JSON.parse, 2 s of commit-hash regexes) and produced
        // nothing the picker shows, so the candidates' metadata rows ARE the results here.
        if (filters.candidatesOnly) {
            const cap = filters.limit ?? planned.length;

            for (const candidate of planned) {
                if (results.length >= cap) {
                    break;
                }

                const rows = metadataFor(candidate.source);
                const metadata =
                    rows.find((row) => row.nativeId === candidate.source.metadata?.sessionId) ??
                    (rows.length === 1 ? rows[0] : undefined);

                if (!metadata || !metadataInScope(metadata, scoped)) {
                    continue;
                }

                const result = resultFromMetadata(metadata, reader.kind);
                result.relevanceScore = candidate.matchCount;
                results.push(result);
            }

            // The snippet the picker shows, from one ripgrep pass over the chosen files.
            if (filters.query && results.length > 0) {
                const query = filters.query;
                const snippets = await prof.measureAsync("search.snippets", () =>
                    matchSnippets({
                        files: results.map((result) => result.metadata.filePath),
                        query,
                        signal: filters.signal,
                    })
                );
                const identifierOnly = new Set<string>();

                for (const result of results) {
                    const snippet = snippets.get(result.metadata.filePath);
                    result.matchedText = snippet?.text;

                    if (snippet?.identifierOnly) {
                        identifierOnly.add(result.metadata.filePath);
                    }
                }

                // The candidate gate counts a hit inside a uuid or a commit hash the same as a
                // hit in what the user wrote, so a short query like `7404` offered 20 sessions
                // where 11 really mention it. These are not dropped — ripgrep saw at most
                // SNIPPET_HITS_PER_FILE windows, so "no prose hit" is evidence, not proof — but
                // they sort last, behind every session whose match is real text.
                const prose = results.filter((result) => !identifierOnly.has(result.metadata.filePath));
                const rest = results.filter((result) => identifierOnly.has(result.metadata.filePath));

                return { results: [...prose, ...rest], issues };
            }

            return { results, issues };
        }

        const scanSource = async ({ source }: (typeof planned)[number]): Promise<MatchedHistorySource | undefined> => {
            filters.signal?.throwIfAborted();
            const candidates = metadataFor(source);
            const metadata =
                candidates.find((candidate) => candidate.nativeId === source.metadata?.sessionId) ??
                (candidates.length === 1 ? candidates[0] : undefined);

            // The scope test below runs on the scanned metadata, which is this row when the reader's
            // records never change it. Then the test can run first: a Codex search in its default
            // cwd scope read 405 transcripts (1.7 GB) in full to keep 2 sessions.
            if (!metadata || (reader.scanKeepsMetadata && !metadataInScope(metadata, scoped))) {
                return;
            }

            try {
                const revision = sourceFingerprint({
                    source,
                    parserVersion: reader.parserVersion,
                    fullMetadataSnapshot: true,
                });
                const match = await searchHistorySource({
                    source,
                    reader,
                    metadata,
                    filters,
                    now: this.options.now?.(),
                    allowMetadataMatch:
                        reader.searchMetadata &&
                        !restricted &&
                        repository.metadata.getSource(metadata.sourceKey)?.metadataRevision ===
                            sourceFingerprint({ source, parserVersion: reader.parserVersion }),
                    onIssue: (issue) => issues.push(issue),
                });

                if (match && metadataInScope(match.metadata, scoped)) {
                    return { source, match, revision };
                }
            } catch (error) {
                filters.signal?.throwIfAborted();
                issues.push({
                    path: source.filePath,
                    message: error instanceof Error ? error.message.slice(0, 300) : "Source search failed",
                });
            }
        };
        const scanCandidate = (candidate: (typeof planned)[number]) =>
            profiler.detail === "all"
                ? prof.measureAsync("search.scan-source", () => scanSource(candidate))
                : scanSource(candidate);
        const stopScan = prof.start("search.scan");

        for (let offset = 0; offset < planned.length; ) {
            filters.signal?.throwIfAborted();
            const remaining = !relevance && filters.limit !== undefined ? filters.limit - results.length : 8;
            if (remaining <= 0) {
                break;
            }
            const batch = planned.slice(offset, offset + Math.min(8, remaining));
            const scanned = await concurrentMap({
                items: batch,
                concurrency: batch.length,
                fn: scanCandidate,
                onError: (_candidate, error) => {
                    throw error;
                },
            });
            for (const item of batch) {
                const candidate = scanned.get(item);
                if (!candidate) {
                    continue;
                }
                if (relevance) {
                    matches.push(candidate);
                } else {
                    const hydrated = await this.hydrateMatch({ candidate, filters, issues });
                    if (hydrated) {
                        results.push(hydrated);
                    }
                }
            }
            offset += batch.length;
        }

        stopScan();
        const ranked = mergeSearchWaves(
            matches
                .filter((candidate) => !candidate.match.metadata.isSubagent)
                .map((candidate) => ({
                    ...candidate,
                    timestamp: candidate.match.timestamp,
                    relevanceScore: candidate.match.relevanceScore,
                })),
            matches
                .filter((candidate) => candidate.match.metadata.isSubagent)
                .map((candidate) => ({
                    ...candidate,
                    timestamp: candidate.match.timestamp,
                    relevanceScore: candidate.match.relevanceScore,
                })),
            { sortByRelevance: ranksByRelevance(filters) }
        );
        // Relevance hydration only: a time-ordered search hydrates inside the scan loop above.
        const stopHydrate = prof.start("search.hydrate");

        for (const candidate of ranked) {
            const hydrated = await this.hydrateMatch({ candidate, filters, issues });

            if (hydrated) {
                results.push(hydrated);
            }

            if (filters.limit !== undefined && filters.limit > 0 && results.length >= filters.limit) {
                break;
            }
        }

        stopHydrate();
        return {
            results: mergeSearchWaves(
                results.filter((result) => !result.session.isSubagent),
                results.filter((result) => result.session.isSubagent),
                {
                    limit: filters.limit,
                    sortByRelevance: relevance,
                }
            ),
            issues,
        };
    }
}
