import type { SQLQueryBindings } from "bun:sqlite";
import { loadBazarConfig } from "@app/bazar/lib/config/load";
import type { BazarConfig, ProfileConfig, SourceConfig } from "@app/bazar/lib/config/types";
import { applyAbsence, applyRead } from "@app/bazar/lib/engine/apply-read";
import { classifyListings, profileWithBands } from "@app/bazar/lib/engine/classify";
import { fetchDetails } from "@app/bazar/lib/engine/detail";
import { type ConfirmStats, confirmMissing, mergeConfirmStats } from "@app/bazar/lib/engine/gone";
import { guardRowShare, ROW_SHARE_GUARD } from "@app/bazar/lib/engine/guards";
import { linkReposts } from "@app/bazar/lib/engine/reposts";
import type { AnyProfile, EngineDeps, ReclassifyCause } from "@app/bazar/lib/engine/types";
import { notifyCandidates, notifyHistory } from "@app/bazar/lib/notify/candidates";
import { candidateKeys, planNotifications } from "@app/bazar/lib/notify/plan";
import { renderHealth } from "@app/bazar/lib/notify/render";
import { type SendStats, sendPlanned, sendReserved } from "@app/bazar/lib/notify/send";
import type { BazarStepContext } from "@app/bazar/lib/pipeline/context";
import { emptyCoverage, type ReadDepth } from "@app/bazar/lib/pipeline/define";
import type { SourceRead } from "@app/bazar/lib/pipeline/read";
import { createRequestRecorder, pruneRequestLog, type RequestRecorder } from "@app/bazar/lib/pipeline/request-log";
import type { Source } from "@app/bazar/lib/sources/types";
import { staleLadderListingIds } from "@app/bazar/lib/store/classifications";
import { type BazarDb, bazarDbPath, immediate, openBazarDb, type Sql } from "@app/bazar/lib/store/db";
import { eventsOfRun, fillClassAtEvent } from "@app/bazar/lib/store/events";
import {
    finishRun,
    freshCoverage,
    insertRun,
    lastCompleteReadOf,
    lastReadOf,
    setRunSnapshot,
    upsertQuery,
} from "@app/bazar/lib/store/runs";
import type { EventRow, QueryRow, RunTrigger } from "@app/bazar/lib/store/schema";
import {
    type RunSnapshot,
    SNAPSHOT_SCHEMA_VERSION,
    type SnapshotRead,
    writeSnapshot,
} from "@app/bazar/lib/store/snapshots";
import { createSourceStateStore, getSourceState, setSourceHealth } from "@app/bazar/lib/store/source-state";
import { logger } from "@genesiscz/utils/logger";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { Storage } from "@genesiscz/utils/storage/storage";

const log = logger.child({ component: "bazar:run" });

/** Bound for the whole run: every wait inside a read ends on it. */
const RUN_DEADLINE_MS = 9 * 60_000;
/** A scheduled run every 15 minutes must not skip a source read 14 minutes 50 seconds ago. */
const SWEEP_GRACE_MS = 60_000;

export interface RunOnceInput {
    profile: string;
    sources?: readonly string[];
    /** Forces the depth of every read (an unseeded query is full anyway). */
    depth?: ReadDepth;
    trigger: RunTrigger;
    /** Skip the whole run when a run finished less than this many minutes ago. */
    maxAgeMinutes?: number;
    /** Default true for a live run and false for a replay: a replay sends only when the caller sets it explicitly. */
    notify?: boolean;
    db?: BazarDb;
    config?: BazarConfig;
    now?: () => Date;
    /** Apply this snapshot instead of fetching (tools bazar run --replay). No network step runs. */
    replay?: RunSnapshot;
    /** The run lock file. Default toolDataDir("bazar", "run"). */
    lockFile?: string;
    /** Where snapshots go. Default toolDataDir("bazar", "snapshots"). */
    snapshotRoot?: string;
    /** Where the full request log goes (tests pass a scratch folder). */
    requestLogRoot?: string;
}

export interface RunReadSummary {
    source: string;
    queryKey: string;
    depth: ReadDepth;
    status: string;
    complete: boolean;
    rows: number;
    seeding: boolean;
    events: number;
    markedMissing: number;
    error: string | null;
}

export type RunOnceResult =
    | { status: "locked" }
    | { status: "fresh"; runId: number; finishedAt: string }
    | {
          status: "finished";
          runId: number;
          reads: RunReadSummary[];
          skipped: Array<{ source: string; queryKey: string; reason: string }>;
          events: Record<string, number>;
          confirm: ConfirmStats[];
          details: number;
          reposts: number;
          notifications: SendStats | null;
          snapshotPath: string | null;
      };

interface PlannedRead {
    source: Source;
    sourceConfig: SourceConfig;
    query: unknown;
    queryRow: QueryRow;
    depth: ReadDepth;
}

/** The single writer that fetches. Holds the run lock for its whole length; a second run returns "locked". */
export async function runOnce(input: RunOnceInput, deps: EngineDeps): Promise<RunOnceResult> {
    const lockFile = input.lockFile ?? toolDataDir("bazar", "run");
    return new Storage("bazar").withFileLock({
        file: lockFile,
        timeout: 1000,
        fn: async () => {
            const db = input.db ?? openBazarDb({ path: bazarDbPath() });

            try {
                return await runLocked(input, deps, db);
            } finally {
                if (!input.db) {
                    db.close();
                }
            }
        },
        onTimeout: (err) => {
            log.info({ err }, "another bazar run holds the lock");
            return { status: "locked" as const };
        },
    });
}

function sourceConfigOf(config: BazarConfig, source: Source): SourceConfig {
    return config.sources[source.id] ?? { enabled: true };
}

function sweepOf(source: Source, config: SourceConfig) {
    return { ...source.defaults.sweep, ...config.sweep };
}

function optionsOf(source: Source, config: SourceConfig): unknown {
    return config.options ?? source.defaults.options;
}

function routeOf(source: Source, config: SourceConfig): string {
    return config.route && source.routeNames.includes(config.route) ? config.route : source.defaultRoute;
}

/** One context (one paced fetcher) per source for the whole run, all ending on the run deadline. */
class RunContexts {
    private readonly open = new Map<string, BazarStepContext>();
    private readonly signal = AbortSignal.timeout(RUN_DEADLINE_MS);
    private readonly recorder: RequestRecorder;
    /** Set once the run row exists, before the first source context is opened. */
    runId: number | null = null;

    constructor(
        private readonly deps: EngineDeps,
        private readonly sql: Sql,
        private readonly config: BazarConfig,
        requestLogRoot?: string
    ) {
        this.recorder = createRequestRecorder({ root: requestLogRoot, sql, enabled: config.global.requestLog.enabled });
    }

    of(source: Source): BazarStepContext {
        const existing = this.open.get(source.id);

        if (existing) {
            return existing;
        }

        const ctx = this.deps.context({
            source,
            config: sourceConfigOf(this.config, source),
            pacing: createSourceStateStore(this.sql),
            signal: this.signal,
            recorder: this.recorder,
            runId: this.runId,
            timeoutMs: this.config.global.http.timeoutMs,
        });
        this.open.set(source.id, ctx);
        return ctx;
    }

    async closeAll(): Promise<void> {
        for (const [source, ctx] of this.open) {
            try {
                await ctx.close();
            } catch (err) {
                log.debug({ err, source }, "closing a source context failed");
            }
        }

        await this.recorder.flush?.();
        this.open.clear();
    }
}

async function runLocked(input: RunOnceInput, deps: EngineDeps, db: BazarDb): Promise<RunOnceResult> {
    const config = input.config ?? (await loadBazarConfig());
    const contexts = new RunContexts(deps, db.raw, config, input.requestLogRoot);

    try {
        return await runWithContexts({ ...input, config }, deps, db, contexts);
    } finally {
        await contexts.closeAll();
    }
}

async function runWithContexts(
    input: RunOnceInput & { config: BazarConfig },
    deps: EngineDeps,
    db: BazarDb,
    contexts: RunContexts
): Promise<RunOnceResult> {
    const sql = db.raw;
    const now = input.now ?? (() => new Date());
    const config = input.config;
    const profileConfig = config.profiles[input.profile];
    const baseProfile = deps.profiles[input.profile];

    if (!profileConfig || !baseProfile) {
        throw new Error(`unknown profile "${input.profile}"; known: ${Object.keys(deps.profiles).join(", ")}`);
    }

    if (input.maxAgeMinutes !== undefined) {
        // Fresh only when every source this run would read was read recently, at the depth it forces.
        const last = freshCoverage(sql, {
            profile: input.profile,
            sources: activeSources({ deps, config, profileConfig, only: input.sources }).map((source) => source.id),
            since: new Date(now().getTime() - input.maxAgeMinutes * 60_000).toISOString(),
            ...(input.depth ? { depth: input.depth } : {}),
        });

        if (last?.finished_at) {
            log.info({ runId: last.id, finishedAt: last.finished_at }, "a run finished recently; no fetch");
            return { status: "fresh", runId: last.id, finishedAt: last.finished_at };
        }
    }

    const profile = profileWithBands(baseProfile, profileConfig.bands);
    const targets = profileConfig.targets ?? [...profile.targets];
    const startedAt = now().toISOString();
    const runId = insertRun(sql, {
        startedAt,
        trigger: input.trigger,
        toolVersion: deps.toolVersion,
        profile: input.profile,
    });
    contexts.runId = runId;
    adoptCrashedRuns(sql, runId);
    log.debug(
        { runId, profile: input.profile, trigger: input.trigger, replay: Boolean(input.replay) },
        "bazar run started"
    );

    const stale = staleLadderListingIds(sql, input.profile, profile.version);

    if (stale.length > 0) {
        classifyListings({
            sql,
            profileId: input.profile,
            profile,
            classify: deps.classify,
            listingIds: stale,
            causeOf: () => "ladder_version",
            runId,
            at: now().toISOString(),
        });
    }

    const skipped: Array<{ source: string; queryKey: string; reason: string }> = [];
    // A snapshot read already carries the guard's verdict of its live run; replay applies it as recorded.
    const collected = input.replay
        ? replayReads(sql, input.replay, deps)
        : (await fetchReads({ sql, input, deps, config, profileConfig, now, skipped, contexts })).map((c) => ({
              ...c,
              ...guardRowShare(sql, {
                  queryId: c.planned.queryRow.id,
                  read: c.read,
                  minRowsShare: config.global.run.minRowsShare,
              }),
          }));

    let snapshotPath: string | null = null;

    if (!input.replay) {
        const snapshot: RunSnapshot = {
            schemaVersion: SNAPSHOT_SCHEMA_VERSION,
            run: {
                id: runId,
                startedAt,
                trigger: input.trigger,
                profile: input.profile,
                toolVersion: deps.toolVersion,
            },
            reads: collected.map((c) => snapshotReadOf(c)),
        };
        snapshotPath = writeSnapshot(snapshot, { root: input.snapshotRoot });
        setRunSnapshot(sql, runId, snapshotPath);
    }

    const seen = new Set<number>();
    const reads: RunReadSummary[] = [];
    const touched = new Set<number>();
    const edited = new Set<number>();
    const newIds: number[] = [];
    const controlIds = new Map<string, string>();

    for (const { planned, read, guard } of collected) {
        const applied = applyRead({
            sql,
            runId,
            at: now().toISOString(),
            source: planned.source,
            query: planned.queryRow,
            read,
            guard,
            seen,
        });
        for (const id of applied.seenIds) {
            touched.add(id);
        }

        for (const id of applied.editedIds) {
            edited.add(id);
        }

        newIds.push(...applied.newIds);

        if (read.listings.length > 0 && !controlIds.has(planned.source.id)) {
            controlIds.set(planned.source.id, read.listings[0].sourceId);
        }

        reads.push({
            source: planned.source.id,
            queryKey: planned.queryRow.query_key,
            depth: read.depth,
            status: read.status,
            complete: read.complete,
            rows: read.listings.length,
            seeding: applied.seeding,
            events: applied.events,
            markedMissing: 0,
            error: "error" in read ? read.error : (guard ?? null),
        });
    }

    // Absence only after every read recorded what it saw: a SKU another query still lists is never delisted here.
    for (const [i, { planned, read }] of collected.entries()) {
        const absent = applyAbsence({
            sql,
            runId,
            at: now().toISOString(),
            source: planned.source,
            query: planned.queryRow,
            read,
            seen,
        });
        reads[i].markedMissing = absent.markedMissing;
        reads[i].events += absent.events;
    }

    const causeOf = (id: number): ReclassifyCause => (edited.has(id) ? "edited" : "ladder_version");
    classifyListings({
        sql,
        profileId: input.profile,
        profile,
        classify: deps.classify,
        listingIds: [...touched],
        causeOf,
        runId,
        at: now().toISOString(),
    });

    let details = 0;
    const confirm: ConfirmStats[] = [];

    if (!input.replay) {
        details = await detailUnknowns({
            sql,
            deps,
            config,
            profile,
            profileId: input.profile,
            runId,
            touched: [...touched],
            now,
            contexts,
        });

        // One budget for the whole probe phase, and only sources this run read: a skipped sweep probes nothing.
        let probeBudget = config.global.run.confirmPerRun;
        const readSources = new Set(reads.map((r) => r.source));
        const probing = activeSources({ deps, config, profileConfig, only: input.sources }).filter((source) =>
            readSources.has(source.id)
        );
        const perSource = new Map<string, ConfirmStats>();

        // Missing listings of every source first; only then may a bulkProbe source fill the rest with active ones, so
        // an earlier source's active fill never takes the budget a later source's disappearances need.
        for (const phase of ["missing", "active"] as const) {
            for (const source of probing) {
                if (probeBudget <= 0 || (phase === "active" && !source.facts.bulkProbe)) {
                    continue;
                }

                const sourceConfig = sourceConfigOf(config, source);
                const stats = await confirmMissing(
                    {
                        sql,
                        source,
                        runId,
                        at: now().toISOString(),
                        budget: probeBudget,
                        profile: input.profile,
                        targets,
                        options: optionsOf(source, sourceConfig),
                        controlId: controlIds.get(source.id) ?? null,
                        phase,
                        notProbedSince: startedAt,
                    },
                    contexts.of(source)
                );
                probeBudget -= stats.asked;
                const earlier = perSource.get(source.id);
                perSource.set(source.id, earlier ? mergeConfirmStats(earlier, stats) : stats);
            }
        }

        confirm.push(...perSource.values());

        const probed = confirm.flatMap((c) => c.refreshedIds);

        if (probed.length > 0) {
            classifyListings({
                sql,
                profileId: input.profile,
                profile,
                classify: deps.classify,
                listingIds: probed,
                causeOf: () => "edited",
                runId,
                at: now().toISOString(),
            });
        }
    }

    const reposts = linkReposts(sql, { runId, at: now().toISOString(), listingIds: newIds });
    fillClassAtEvent(sql, runId, input.profile);

    let notifications: SendStats | null = null;

    // A replay's reads are a recorded past, not the sources now: it sends nothing unless the caller opts in.
    const deliver = input.notify ?? !input.replay;

    if (deliver) {
        notifications = await notifyRun({ sql, deps, profileConfig, profileId: input.profile, runId, now });
    }

    if (!input.replay) {
        await trackHealth({ sql, deps, profileConfig, profileId: input.profile, runId, reads, now, deliver });
    }

    finishRun(sql, runId, now().toISOString());

    if (!input.replay) {
        pruneRequestLogSafely({ root: input.requestLogRoot, sql, keepDays: config.global.requestLog.keepDays, now });
    }
    const events = countEvents(sql, runId);
    log.debug({ runId, reads: reads.length, events }, "bazar run finished");
    return {
        status: "finished",
        runId,
        reads,
        skipped,
        events,
        confirm,
        details,
        reposts,
        notifications,
        snapshotPath,
    };
}

/** Retention runs after the run finished: a failure is logged and retried by the next run, never the run's failure. */
function pruneRequestLogSafely(input: { root?: string; sql: Sql; keepDays: number; now: () => Date }): void {
    try {
        const prunedDays = pruneRequestLog({
            root: input.root,
            sql: input.sql,
            keepDays: input.keepDays,
            now: input.now(),
        });

        if (prunedDays > 0) {
            log.debug({ prunedDays }, "old request log days removed");
        }
    } catch (err) {
        log.warn({ err }, "request log retention failed; the next run tries again");
    }
}

/**
 * The run holds the lock, so a run without finished_at below it crashed. Its committed events (a new listing's
 * created event above all) move to this run, so they reach windows and notifications once this run finishes, and
 * the crashed run itself stays out of every window (G8). An event this run would duplicate stays where it was.
 * A moved event gets a new id above every existing one: a cursor acknowledged on a later event (a verdict written
 * after the crash) would otherwise skip it for ever.
 */
function adoptCrashedRuns(sql: Sql, runId: number): void {
    const adopted = immediate(sql, () => {
        const crashed = sql
            .query<EventRow, SQLQueryBindings[]>(
                "SELECT * FROM events WHERE run_id IN (SELECT id FROM runs WHERE finished_at IS NULL AND id < ?) ORDER BY id"
            )
            .all(runId);
        let moved = 0;

        for (const e of crashed) {
            const result = sql
                .query<never, SQLQueryBindings[]>(
                    `INSERT OR IGNORE INTO events (run_id, at, listing_id, kind, profile, old_json, new_json, class_at_event,
                        dedupe) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
                )
                .run(runId, e.at, e.listing_id, e.kind, e.profile, e.old_json, e.new_json, e.class_at_event, e.dedupe);

            if (result.changes === 0) {
                continue;
            }

            const id = Number(result.lastInsertRowid);
            sql.query<never, SQLQueryBindings[]>("UPDATE notifications SET event_id = ? WHERE event_id = ?").run(
                id,
                e.id
            );
            sql.query<never, SQLQueryBindings[]>("DELETE FROM events WHERE id = ?").run(e.id);
            moved++;
        }

        return moved;
    });

    if (adopted > 0) {
        log.warn({ runId, adopted }, "events of a crashed run moved to this run");
    }
}

function activeSources(input: {
    deps: EngineDeps;
    config: BazarConfig;
    profileConfig: ProfileConfig;
    only?: readonly string[];
}): Source[] {
    const out: Source[] = [];

    for (const id of Object.keys(input.profileConfig.queries)) {
        const source = input.deps.sources[id];

        if (!source) {
            log.warn({ source: id }, "the profile names a source that does not exist; skipped");
            continue;
        }

        if (input.only && input.only.length > 0 && !input.only.includes(id)) {
            continue;
        }

        if (!sourceConfigOf(input.config, source).enabled) {
            continue;
        }

        out.push(source);
    }

    return out;
}

interface CollectedRead {
    planned: PlannedRead;
    read: SourceRead;
    /** ROW_SHARE_GUARD when the row-share guard downgraded the read. */
    guard?: string | null;
}

async function fetchReads(input: {
    sql: Sql;
    input: RunOnceInput;
    deps: EngineDeps;
    config: BazarConfig;
    profileConfig: ProfileConfig;
    now: () => Date;
    skipped: Array<{ source: string; queryKey: string; reason: string }>;
    contexts: RunContexts;
}): Promise<CollectedRead[]> {
    const { sql, deps, config, now } = input;
    const perSource: PlannedRead[][] = [];

    for (const source of activeSources({
        deps,
        config,
        profileConfig: input.profileConfig,
        only: input.input.sources,
    })) {
        const sourceConfig = sourceConfigOf(config, source);
        const sweep = sweepOf(source, sourceConfig);
        const plans: PlannedRead[] = [];

        for (const query of input.profileConfig.queries[source.id] ?? []) {
            let queryKey: string;

            try {
                queryKey = source.queryKey(query);
            } catch (err) {
                log.warn({ err, source: source.id, query }, "a configured query does not parse; skipped");
                input.skipped.push({ source: source.id, queryKey: "?", reason: "query_invalid" });
                continue;
            }

            const queryRow = upsertQuery(sql, { source: source.id, queryKey, query: source.parseQuery(query) });
            const last = lastReadOf(sql, queryRow.id);
            const nowMs = now().getTime();

            if (
                input.input.depth === undefined &&
                queryRow.seeded_run_id !== null &&
                last &&
                nowMs - Date.parse(last.finished_at) < sweep.everyMinutes * 60_000 - SWEEP_GRACE_MS
            ) {
                input.skipped.push({ source: source.id, queryKey, reason: "swept_recently" });
                continue;
            }

            plans.push({
                source,
                sourceConfig,
                query,
                queryRow,
                depth: depthFor({
                    sql,
                    queryRow,
                    forced: input.input.depth,
                    fullEveryMinutes: sweep.fullEveryMinutes,
                    nowMs,
                }),
            });
        }

        perSource.push(plans);
    }

    const results = await Promise.all(
        perSource.map(async (plans) => {
            const out: CollectedRead[] = [];

            for (const planned of plans) {
                out.push({
                    planned,
                    read: await readOne({
                        planned,
                        deps,
                        now,
                        ctx: input.contexts.of(planned.source),
                        maxSkipShare: config.global.run.maxSkipShare,
                    }),
                });
            }

            return out;
        })
    );
    return results.flat();
}

function depthFor(input: {
    sql: Sql;
    queryRow: QueryRow;
    forced?: ReadDepth;
    fullEveryMinutes: number;
    nowMs: number;
}): ReadDepth {
    if (input.queryRow.seeded_run_id === null) {
        return "full";
    }

    if (input.forced) {
        return input.forced;
    }

    if (input.fullEveryMinutes <= 0) {
        return "full";
    }

    const lastComplete = lastCompleteReadOf(input.sql, input.queryRow.id);

    if (!lastComplete || input.nowMs - Date.parse(lastComplete.finished_at) >= input.fullEveryMinutes * 60_000) {
        return "full";
    }

    return "head";
}

async function readOne(input: {
    planned: PlannedRead;
    deps: EngineDeps;
    now: () => Date;
    ctx: BazarStepContext;
    maxSkipShare: number;
}): Promise<SourceRead> {
    const { planned, deps, ctx } = input;
    const startedAt = input.now().toISOString();

    try {
        return await deps.runRead(
            {
                source: planned.source,
                query: planned.query,
                options: optionsOf(planned.source, planned.sourceConfig),
                route: routeOf(planned.source, planned.sourceConfig),
                depth: planned.depth,
                maxSkipShare: input.maxSkipShare,
            },
            ctx
        );
    } catch (err) {
        log.warn({ err, source: planned.source.id }, "runRead threw; recorded as a failed read");
        return {
            source: planned.source.id,
            queryKey: planned.queryRow.query_key,
            route: routeOf(planned.source, planned.sourceConfig),
            depth: planned.depth,
            coverage: emptyCoverage(),
            startedAt,
            finishedAt: input.now().toISOString(),
            status: "failed",
            complete: false,
            listings: [],
            error: err instanceof Error ? err.message : String(err),
        };
    }
}

function snapshotReadOf({ planned, read, guard }: CollectedRead): SnapshotRead {
    return {
        source: planned.source.id,
        queryKey: planned.queryRow.query_key,
        query: planned.query,
        route: read.route,
        depth: read.depth,
        status: read.status,
        complete: read.complete,
        coverage: read.coverage,
        startedAt: read.startedAt,
        finishedAt: read.finishedAt,
        error: "error" in read ? read.error : (guard ?? null),
        listings: read.listings,
    };
}

/** Rebuilds typed reads from a snapshot. A snapshot read claims complete only with status ok and depth full. */
function replayReads(sql: Sql, snapshot: RunSnapshot, deps: EngineDeps): CollectedRead[] {
    const out: CollectedRead[] = [];

    for (const r of snapshot.reads) {
        const source = deps.sources[r.source];

        if (!source) {
            log.warn({ source: r.source }, "snapshot names a source this build does not have; skipped");
            continue;
        }

        const queryRow = upsertQuery(sql, { source: r.source, queryKey: r.queryKey, query: r.query });
        const planned: PlannedRead = {
            source,
            sourceConfig: { enabled: true },
            query: r.query,
            queryRow,
            depth: r.depth,
        };
        const base = {
            source: r.source,
            queryKey: r.queryKey,
            route: r.route,
            depth: r.depth,
            coverage: r.coverage,
            startedAt: r.startedAt,
            finishedAt: r.finishedAt,
        };
        let read: SourceRead;
        let guard: string | null = null;

        if (r.status === "ok" && r.complete && r.depth === "full") {
            read = { ...base, status: "ok", complete: true, listings: r.listings };
        } else if (r.status === "ok" || r.status === "partial") {
            read = { ...base, status: r.status, complete: false, listings: r.listings };
            guard = r.error === ROW_SHARE_GUARD ? ROW_SHARE_GUARD : null;
        } else {
            read = { ...base, status: r.status, complete: false, listings: [], error: r.error ?? r.status };
        }

        out.push({ planned, read, guard });
    }

    return out;
}

async function detailUnknowns(input: {
    sql: Sql;
    deps: EngineDeps;
    config: BazarConfig;
    profile: AnyProfile;
    profileId: string;
    runId: number;
    touched: number[];
    now: () => Date;
    contexts: RunContexts;
}): Promise<number> {
    const { sql, deps, profile } = input;
    const budget = Math.floor(input.config.global.run.detailPerRun);

    if (budget <= 0 || input.touched.length === 0) {
        return 0;
    }

    const rows = sql
        .query<{ id: number; source: string; source_id: string; url: string }, SQLQueryBindings[]>(
            `SELECT l.id, l.source, l.source_id, l.url FROM listings l
             JOIN listing_class lc ON lc.listing_id = l.id AND lc.profile = ?
             WHERE lc.class = ? AND l.description_complete = 0 AND l.state = 'active' AND l.last_seen_run = ?
             ORDER BY l.id DESC
             LIMIT ?`
        )
        .all(input.profileId, profile.unknownClass, input.runId, budget);
    let fetched = 0;
    const bySource = new Map<string, Array<{ sourceId: string; url: string }>>();

    for (const row of rows) {
        bySource.set(row.source, [...(bySource.get(row.source) ?? []), { sourceId: row.source_id, url: row.url }]);
    }

    for (const [sourceId, targets] of bySource) {
        const source = deps.sources[sourceId];

        if (!source) {
            continue;
        }

        const sourceConfig = sourceConfigOf(input.config, source);
        const stats = await fetchDetails(
            {
                sql,
                source,
                runId: input.runId,
                at: () => input.now().toISOString(),
                targets,
                options: optionsOf(source, sourceConfig),
            },
            input.contexts.of(source)
        );
        fetched += stats.fetched;
        classifyListings({
            sql,
            profileId: input.profileId,
            profile,
            classify: deps.classify,
            listingIds: stats.refreshedIds,
            causeOf: () => "detail_fetched",
            runId: input.runId,
            at: input.now().toISOString(),
        });
    }

    return fetched;
}

function sourceLabels(deps: EngineDeps): Record<string, string> {
    return Object.fromEntries(Object.values(deps.sources).map((s) => [s.id, s.label]));
}

async function notifyRun(input: {
    sql: Sql;
    deps: EngineDeps;
    profileConfig: ProfileConfig;
    profileId: string;
    runId: number;
    now: () => Date;
}): Promise<SendStats> {
    const { sql, profileConfig } = input;
    const events = eventsOfRun(sql, input.runId).filter((e) => e.profile === "" || e.profile === input.profileId);
    const candidates = notifyCandidates(sql, {
        profile: input.profileId,
        events,
        sourceLabels: sourceLabels(input.deps),
    });
    const { rules, throttle } = profileConfig.notify;
    const { sentToday, history } = notifyHistory(sql, {
        profile: input.profileId,
        now: input.now(),
        keys: candidateKeys({ profile: input.profileId, events: candidates, rules }),
        recentMinutes: throttle.perListingCooldownMinutes,
    });
    const plan = planNotifications({
        profile: input.profileId,
        events: candidates,
        rules,
        throttle,
        sentToday,
        history,
        now: input.now(),
    });
    log.debug({ send: plan.send.length, digest: plan.digest.length, held: plan.held.length }, "notification plan");
    return sendPlanned({
        sql,
        plan,
        dispatch: input.deps.dispatch,
        now: input.now,
        freshWithinHours: profileConfig.notify.throttle.freshWithinHours,
    });
}

/**
 * After afterFailedRuns failed reads in a row: one message, and one more on recovery. The failure streak is kept on
 * every live run; deliver (notifications on) only decides whether a message goes out, so a --no-notify run that
 * succeeds still ends a streak.
 */
async function trackHealth(input: {
    sql: Sql;
    deps: EngineDeps;
    profileConfig: ProfileConfig;
    profileId: string;
    runId: number;
    reads: readonly RunReadSummary[];
    now: () => Date;
    deliver: boolean;
}): Promise<void> {
    const { sql } = input;
    const bySource = new Map<string, RunReadSummary[]>();

    for (const read of input.reads) {
        bySource.set(read.source, [...(bySource.get(read.source) ?? []), read]);
    }

    for (const [sourceId, reads] of bySource) {
        const ok = reads.some((r) => r.status === "ok" || r.status === "partial");
        const state = getSourceState(sql, sourceId);
        const label = input.deps.sources[sourceId]?.label ?? sourceId;
        const stats: SendStats = { reserved: 0, sent: 0, delivered: 0, duplicates: 0, retried: 0 };

        if (ok) {
            if (input.deliver && state?.health_notified_at && state.failing_since_run !== null) {
                const text = renderHealth({ sourceLabel: label, status: "ok", failedRuns: 0, recovered: true });
                await sendReserved({
                    sql,
                    reservation: healthReservation({
                        profile: input.profileId,
                        key: `${sourceId}/${state.failing_since_run}/recovered`,
                        text,
                        at: input.now(),
                    }),
                    dispatch: input.deps.dispatch,
                    now: input.now,
                    stats,
                });
            }

            if (state?.failing_since_run !== null && state !== null) {
                setSourceHealth(sql, { source: sourceId, failingSinceRun: null, healthNotifiedAt: null });
            }

            continue;
        }

        const failingSince = state?.failing_since_run ?? input.runId;
        const failedRuns =
            sql
                .query<{ n: number }, SQLQueryBindings[]>(
                    "SELECT COUNT(DISTINCT run_id) AS n FROM reads WHERE source = ? AND run_id >= ?"
                )
                .get(sourceId, failingSince)?.n ?? 0;
        let notifiedAt = state?.health_notified_at ?? null;

        if (input.deliver && failedRuns >= input.profileConfig.notify.health.afterFailedRuns && notifiedAt === null) {
            const text = renderHealth({ sourceLabel: label, status: reads[0].status, failedRuns, recovered: false });
            await sendReserved({
                sql,
                reservation: healthReservation({
                    profile: input.profileId,
                    key: `${sourceId}/${failingSince}/failing`,
                    text,
                    at: input.now(),
                }),
                dispatch: input.deps.dispatch,
                now: input.now,
                stats,
            });
            notifiedAt = input.now().toISOString();
        }

        setSourceHealth(sql, { source: sourceId, failingSinceRun: failingSince, healthNotifiedAt: notifiedAt });
    }
}

function healthReservation(input: {
    profile: string;
    key: string;
    text: { title: string; message: string };
    at: Date;
}) {
    return {
        dedupeKey: `${input.profile}/health/${input.key}`,
        profile: input.profile,
        ruleId: "health",
        listingId: null,
        eventId: null,
        sellerKey: null,
        rootKey: null,
        priceCzk: null,
        title: input.text.title,
        message: input.text.message,
        openUrl: null,
        timeSensitive: false,
        reservedAt: input.at.toISOString(),
    };
}

function countEvents(sql: Sql, runId: number): Record<string, number> {
    const rows = sql
        .query<{ kind: string; n: number }, SQLQueryBindings[]>(
            "SELECT kind, COUNT(*) AS n FROM events WHERE run_id = ? GROUP BY kind"
        )
        .all(runId);
    return Object.fromEntries(rows.map((r) => [r.kind, r.n]));
}
