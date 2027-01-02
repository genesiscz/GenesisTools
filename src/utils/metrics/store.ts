import { Database, type Statement } from "bun:sqlite";
import { existsSync, mkdirSync, statfsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { type Migration, runMigrations } from "@genesiscz/utils/database/migrations";
import { applyPragmas } from "@genesiscz/utils/database/pragmas";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import {
    type CheckpointMark,
    checkpointAt,
    checkpointSpan,
    checkpointWindows,
    resolveCheckpointBounds,
} from "./checkpoints";
import {
    assertDimName,
    assertMetricsName,
    checkCheckpoint,
    checkKeep,
    isDimName,
    MAX_KEEP_DAYS,
    MetricsInputError,
} from "./dims";
import { applyKeepDay, dayStart, type KeepDayOptions, keepInForce, planKeep, producerKeepOf, userKeepOf } from "./keep";
import { addContext, CONTEXT_SORT, daysText, queryWithTotals, removedDaysIn, sortRows } from "./keep-query";
import { METRICS_MIGRATION_SCOPE, METRICS_MIGRATIONS } from "./migrations";
import {
    type AggregateOptions,
    buildAggregateSql,
    buildEventsSql,
    buildFirstAtSql,
    type ContextField,
    dimIndexName,
    dimIndexSql,
    namesCheckpoint,
    type PercentileMode,
} from "./sql";
import {
    CHECKPOINT_GROUP,
    type Dims,
    type MetricCatalogEntry,
    type MetricCheckpoint,
    type MetricCheckpointInput,
    type MetricCompactResult,
    type MetricDefinition,
    type MetricEventRow,
    type MetricEventsQuery,
    type MetricEventsResult,
    type MetricKeep,
    type MetricKeepChoice,
    type MetricKeepEntry,
    type MetricKeepInForce,
    type MetricPruneResult,
    type MetricQuery,
    type MetricQueryResult,
    type MetricQueryRow,
    RATE_AGGREGATES,
    type SpoolFileState,
    type StoredEvent,
} from "./types";

const { log } = logger.scoped("metrics-store");

/** How far a file was read once a batch of its lines is in: written in the same transaction as the events. */
export interface ReadCursor {
    path: string;
    offset: number;
    lines: number;
}

export interface MetricsStoreOptions {
    /** The database file, or `:memory:`. */
    path: string;
    /** Forces how percentiles are computed; by default SQLite's `percentile()` when this build has it. */
    percentiles?: PercentileMode;
}

interface CheckpointRow {
    project: string;
    name: string;
    at: number;
    commit_sha: string | null;
    repo: string | null;
    note: string | null;
    data: string | null;
}

function checkpointOf(row: CheckpointRow): MetricCheckpoint {
    return {
        project: row.project,
        name: row.name,
        at: row.at,
        ...(row.commit_sha === null ? {} : { commit: row.commit_sha }),
        ...(row.repo === null ? {} : { repo: row.repo }),
        ...(row.note === null ? {} : { note: row.note }),
        ...(row.data === null ? {} : { data: SafeJSON.parse(row.data, { strict: true }) }),
    };
}

const CHECKPOINT_COLUMNS =
    "projects.name AS project, checkpoints.name AS name, checkpoints.at AS at, checkpoints.commit_sha AS commit_sha, checkpoints.repo AS repo, checkpoints.note AS note, checkpoints.data AS data";

interface MetricRow {
    id: number;
    project: string;
    name: string;
    unit: string | null;
    description: string | null;
    dims_json: string;
    keep_json: string | null;
    keep_user: string | null;
}

interface TotalsRow {
    metric_id: number;
    first: string;
    last: string;
    days: number;
    events: number;
}

/** The share of free pages from which `compact` rebuilds the file. */
const COMPACT_FREE_SHARE = 0.2;

export interface PruneOptions {
    /** Delete (without a rule) or total and remove (with a rule) what is older than this. */
    before?: number;
    dryRun?: boolean;
    now?: number;
    /** A test's seam, as in {@link applyKeepDay}. */
    beforeCheck?: KeepDayOptions["beforeCheck"];
}

function dimsOf(text: string): Dims {
    const parsed: unknown = SafeJSON.parse(text, { strict: true });

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return {};
    }

    return Object.fromEntries(Object.entries(parsed).map(([name, value]) => [name, groupValue(value)]));
}

interface MetricCounts {
    count: number;
    first: number | null;
    last: number | null;
}

const METRIC_COLUMNS =
    "metrics.id AS id, projects.name AS project, metrics.name AS name, metrics.unit AS unit, metrics.description AS description, metrics.dims_json AS dims_json";

const TOTALS_SQL =
    "SELECT metric_id, MIN(day) AS first, MAX(day) AS last, COUNT(*) AS days, SUM(events) AS events FROM daily_state WHERE removed_at IS NOT NULL";

function catalogEntryOf(row: MetricRow, counts: MetricCounts | undefined, totals?: TotalsRow): MetricCatalogEntry {
    const keep = keepInForce(row.keep_json, row.keep_user);
    return {
        project: row.project,
        metric: row.name,
        ...(row.unit ? { unit: row.unit } : {}),
        ...(row.description ? { description: row.description } : {}),
        dims: declaredDims(row.dims_json),
        count: counts?.count ?? 0,
        ...(counts?.first != null ? { first: counts.first } : {}),
        ...(counts?.last != null ? { last: counts.last } : {}),
        ...(keep ? { keep } : {}),
        ...(totals
            ? { totals: { from: totals.first, to: totals.last, days: totals.days, events: totals.events } }
            : {}),
    };
}

/** A spool chunk for {@link MetricsStore.ingest}: what it declares, the checkpoints it upserts, its events and offset. */
export interface IngestChunk {
    definitions: readonly MetricDefinition[];
    checkpoints: readonly MetricCheckpointInput[];
    events: readonly StoredEvent[];
    cursor: ReadCursor;
    now: number;
}

function declaredDims(text: string): string[] {
    const parsed: unknown = SafeJSON.parse(text, { strict: true });
    return Array.isArray(parsed)
        ? parsed.filter((dim): dim is string => typeof dim === "string" && isDimName(dim))
        : [];
}

function numberOrNull(value: unknown): number | null {
    return typeof value === "number" ? value : null;
}

function groupValue(value: unknown): string | number | boolean | null {
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : null;
}

function probePercentile(db: Database): PercentileMode {
    try {
        db.query("SELECT percentile(1, 50) AS p").get();
        return "native";
    } catch (error) {
        log.debug({ error }, "this SQLite has no percentile(); percentiles use a window function");
        return "window";
    }
}

/**
 * The metrics database: one SQLite file per machine, opened only by the metrics service (and by tests and the
 * benchmark). Events are the source of truth; every statistic is a query over them, built by `sql.ts`.
 */
export class MetricsStore {
    readonly percentiles: PercentileMode;
    private readonly ids = new Map<string, number>();
    /** The dim indexes this process made or saw, by index name: a later define skips the migration path for them. */
    private readonly dimIndexes = new Set<string>();
    private readonly insertEvent: Statement;
    private readonly writeCursor: Statement;

    private constructor(
        private readonly db: Database,
        readonly path: string,
        percentiles: PercentileMode | undefined,
        /** False for a read-only store whose file predates the checkpoints migration. */
        private readonly hasCheckpoints = true,
        /** False for a read-only store whose file predates the keep rules migration. */
        private readonly hasKeep = true
    ) {
        this.percentiles = percentiles ?? probePercentile(db);
        this.insertEvent = db.prepare(
            "INSERT INTO events (metric_id, at, value, dims, context) VALUES (?, ?, ?, ?, ?)"
        );
        this.writeCursor = db.prepare(
            "INSERT INTO spool_files (path, offset, lines, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET offset = excluded.offset, lines = excluded.lines, updated_at = excluded.updated_at"
        );
    }

    static open(options: MetricsStoreOptions): MetricsStore {
        if (options.path !== ":memory:") {
            mkdirSync(dirname(options.path), { recursive: true });
        }

        const db = new Database(options.path, { create: true });
        applyPragmas(db, { journalMode: "WAL", busyTimeoutMs: 5_000, synchronous: "NORMAL" });
        runMigrations(db, METRICS_MIGRATIONS, { tableName: METRICS_MIGRATION_SCOPE });
        log.debug({ path: options.path }, "metrics store opened");
        return new MetricsStore(db, options.path, options.percentiles);
    }

    /**
     * The store opened to read only, for a diagnostic (`list`, `status`) while no service runs: no migration, no
     * pragma write, no file made. Undefined when the file does not exist or holds no metrics tables yet.
     */
    static openReadOnly(path: string): MetricsStore | undefined {
        if (!existsSync(path)) {
            return undefined;
        }

        const db = new Database(path, { readonly: true });
        const tables = new Set(
            db
                .query<{ name: string }, []>(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('events', 'metrics', 'projects', 'spool_files', 'checkpoints', 'daily_state')"
                )
                .all()
                .map((row) => row.name)
        );

        if (!["events", "metrics", "projects", "spool_files"].every((name) => tables.has(name))) {
            db.close();
            return undefined;
        }

        log.debug({ path, checkpoints: tables.has("checkpoints") }, "metrics store opened read-only");
        return new MetricsStore(db, path, undefined, tables.has("checkpoints"), tables.has("daily_state"));
    }

    /**
     * The held statements go first: `db.close()` postpones the real close while a `db.prepare()` statement lives, and
     * bun then checkpoints the connection at the process exit, which dies with a bus error when the file's volume is
     * gone by then (`.claude/rules/database.md`).
     */
    close(): void {
        this.insertEvent.finalize();
        this.writeCursor.finalize();
        this.db.close();
    }

    /** The metric's id; undefined when it does not exist. */
    private findMetricId(project: string, metric: string): number | undefined {
        const key = `${project}\u0000${metric}`;
        const cached = this.ids.get(key);

        if (cached !== undefined) {
            return cached;
        }

        const found = this.db
            .query<{ id: number }, [string, string]>(
                "SELECT metrics.id AS id FROM metrics JOIN projects ON projects.id = metrics.project_id WHERE projects.name = ? AND metrics.name = ?"
            )
            .get(project, metric);

        if (found) {
            this.ids.set(key, found.id);
        }

        return found?.id;
    }

    /** The metric's id, creating the project and the metric when they are new. */
    private ensureMetricId(project: string, metric: string): number {
        const existing = this.findMetricId(project, metric);

        if (existing !== undefined) {
            return existing;
        }

        const key = `${project}\u0000${metric}`;
        const now = Date.now();
        const projectId = this.ensureProjectId(project, now);
        const inserted = this.db
            .query<{ id: number }, [number, string, number]>(
                "INSERT INTO metrics (project_id, name, created_at) VALUES (?, ?, ?) RETURNING id"
            )
            .get(projectId, metric, now);

        if (!inserted) {
            throw new Error(`metric ${project}/${metric} was not created`);
        }

        log.debug({ project, metric, id: inserted.id }, "metric created");
        this.ids.set(key, inserted.id);
        return inserted.id;
    }

    /** The project's id, creating the project when it is new. */
    private ensureProjectId(project: string, now: number): number {
        this.db.run("INSERT INTO projects (name, created_at) VALUES (?, ?) ON CONFLICT(name) DO NOTHING", [
            project,
            now,
        ]);
        const row = this.db.query<{ id: number }, [string]>("SELECT id FROM projects WHERE name = ?").get(project);

        if (!row) {
            throw new Error(`metrics project ${project} was not created`);
        }

        return row.id;
    }

    /**
     * Runs `work` in one transaction. A rolled-back transaction may have created a metric whose id the cache now holds,
     * so the cache goes with it: a later write must not use an id SQLite took back or gave to another metric.
     */
    private write<T>(work: () => T): T {
        try {
            return this.db.transaction(work)();
        } catch (error) {
            this.ids.clear();
            throw error;
        }
    }

    /**
     * Adds a checkpoint, or updates the one of that name: a field given replaces the stored one, a field left out keeps
     * it. `at` is now for a new checkpoint without one, and stays for an existing one.
     */
    addCheckpoint(input: MetricCheckpointInput, now = Date.now()): MetricCheckpoint {
        const checkpoint = this.write(() => this.upsertCheckpoint(input, now));
        const stored = this.checkpoints(checkpoint.project).find((each) => each.name === checkpoint.name);

        if (!stored) {
            throw new Error(`checkpoint ${checkpoint.project}/${checkpoint.name} is missing after add`);
        }

        log.debug({ project: stored.project, name: stored.name, at: stored.at }, "metrics checkpoint added");
        return stored;
    }

    /** The upsert of {@link addCheckpoint}, inside the caller's transaction. */
    private upsertCheckpoint(input: MetricCheckpointInput, now: number): { project: string; name: string } {
        const check = checkCheckpoint(input, now);

        if (!check.ok) {
            throw new MetricsInputError(`checkpoint: ${check.reason}`);
        }

        const { checkpoint } = check;
        const projectId = this.ensureProjectId(checkpoint.project, now);
        this.db.run(
            "INSERT INTO checkpoints (project_id, name, at, commit_sha, repo, note, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, name) DO UPDATE SET at = COALESCE(?, checkpoints.at), commit_sha = COALESCE(excluded.commit_sha, checkpoints.commit_sha), repo = COALESCE(excluded.repo, checkpoints.repo), note = COALESCE(excluded.note, checkpoints.note), data = COALESCE(excluded.data, checkpoints.data), updated_at = excluded.updated_at",
            [
                projectId,
                checkpoint.name,
                checkpoint.at ?? now,
                checkpoint.commit ?? null,
                checkpoint.repo ?? null,
                checkpoint.note ?? null,
                check.dataJson ?? null,
                now,
                now,
                checkpoint.at ?? null,
            ]
        );

        return { project: checkpoint.project, name: checkpoint.name };
    }

    /** The checkpoints of one project, or of every project, by project and time. */
    checkpoints(project?: string): MetricCheckpoint[] {
        if (!this.hasCheckpoints) {
            return [];
        }

        const from = `SELECT ${CHECKPOINT_COLUMNS} FROM checkpoints JOIN projects ON projects.id = checkpoints.project_id`;
        const order = "ORDER BY projects.name, checkpoints.at, checkpoints.id";

        if (project === undefined) {
            return this.db.query<CheckpointRow, []>(`${from} ${order}`).all().map(checkpointOf);
        }

        return this.db
            .query<CheckpointRow, [string]>(`${from} WHERE projects.name = ? ${order}`)
            .all(project)
            .map(checkpointOf);
    }

    /** Removes a checkpoint; answers whether one was there. */
    removeCheckpoint(project: string, name: string): boolean {
        const removed = this.db.run(
            "DELETE FROM checkpoints WHERE name = ? AND project_id = (SELECT id FROM projects WHERE name = ?)",
            [name, project]
        ).changes;
        log.debug({ project, name, removed }, "metrics checkpoint removed");
        return removed > 0;
    }

    /** The checkpoints a query reads, sorted by time; none when it does not name the checkpoint. */
    private marksFor(filter: Parameters<typeof namesCheckpoint>[0]): CheckpointMark[] {
        return namesCheckpoint(filter)
            ? this.checkpoints(filter.project).map((checkpoint) => ({ name: checkpoint.name, at: checkpoint.at }))
            : [];
    }

    /** Declares a metric: its unit, description and the dims that get an index. A later call adds dims. */
    define(definition: MetricDefinition): MetricCatalogEntry {
        const { id, dims } = this.write(() => this.writeDefinition(definition));
        this.ensureDimIndexes(id, dims);
        log.debug({ project: definition.project, metric: definition.metric, dims: definition.dims }, "metric defined");
        return this.catalogEntry(id);
    }

    /** The metadata write of {@link define}, inside the caller's transaction; answers the metric id and all its dims. */
    private writeDefinition(definition: MetricDefinition): { id: number; dims: string[] } {
        const project = assertMetricsName("project", definition.project);
        const metric = assertMetricsName("metric", definition.metric);
        const dims = (definition.dims ?? []).map(assertDimName);
        const checked = definition.keep === undefined ? undefined : checkKeep(definition.keep);

        if (checked && !checked.ok) {
            throw new MetricsInputError(`${project}/${metric}: ${checked.reason}`);
        }

        const id = this.ensureMetricId(project, metric);

        if (checked?.ok) {
            this.assertContextJoins(id, checked.keep);
        }

        const row = this.db
            .query<{ dims_json: string }, [number]>("SELECT dims_json FROM metrics WHERE id = ?")
            .get(id);
        const merged = [...new Set([...declaredDims(row?.dims_json ?? "[]"), ...dims])];
        // `keep_json` is the producer's last word; the owner's `keep_user` is never written here.
        this.db.run(
            "UPDATE metrics SET unit = COALESCE(?, unit), description = COALESCE(?, description), dims_json = ?, keep_json = COALESCE(?, keep_json) WHERE id = ?",
            [
                definition.unit ?? null,
                definition.description ?? null,
                SafeJSON.stringify(merged, { strict: true }),
                checked ? SafeJSON.stringify(checked.keep, { strict: true }) : null,
                id,
            ]
        );
        return { id, dims: merged };
    }

    /**
     * Creates the index of each declared dim of a metric through the serialized migration path (BEGIN IMMEDIATE and a
     * recheck under the lock), so two processes cannot race on the DDL. An index already there costs one lookup, once
     * per process: an index this process made or saw is not looked up again.
     */
    private ensureDimIndexes(id: number, dims: readonly string[]): void {
        const missing = dims.filter((dim) => !this.dimIndexes.has(dimIndexName(id, dim)));

        if (missing.length === 0) {
            return;
        }

        const migrations = missing.map(
            (dim): Migration => ({
                id: `dim-index-${dimIndexName(id, dim)}`,
                description: `the index of dim ${dim} of metric ${id}`,
                isApplied: (db) =>
                    db
                        .query<{ name: string }, [string]>(
                            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?"
                        )
                        .get(dimIndexName(id, dim)) !== null,
                apply: (db) => {
                    db.run(dimIndexSql(id, dim));
                },
            })
        );
        runMigrations(this.db, migrations, { tableName: METRICS_MIGRATION_SCOPE });

        for (const dim of missing) {
            this.dimIndexes.add(dimIndexName(id, dim));
        }
    }

    /** One metric's catalog entry, its counts read from its own events only. */
    private catalogEntry(id: number): MetricCatalogEntry {
        const row = this.db
            .query<MetricRow, [number]>(
                `SELECT ${this.metricColumns()} FROM metrics JOIN projects ON projects.id = metrics.project_id WHERE metrics.id = ?`
            )
            .get(id);

        if (!row) {
            throw new Error(`metric ${id} is missing after define`);
        }

        const counts = this.db
            .query<MetricCounts, [number]>(
                "SELECT COUNT(*) AS count, MIN(at) AS first, MAX(at) AS last FROM events WHERE metric_id = ?"
            )
            .get(id);
        return catalogEntryOf(row, counts ?? undefined, this.totalsOf(id));
    }

    /** The metric columns a catalog entry reads; a file without the keep rules answers them as NULL. */
    private metricColumns(): string {
        return `${METRIC_COLUMNS}, ${this.hasKeep ? "metrics.keep_json AS keep_json, metrics.keep_user AS keep_user" : "NULL AS keep_json, NULL AS keep_user"}`;
    }

    private totalsOf(id: number): TotalsRow | undefined {
        if (!this.hasKeep) {
            return undefined;
        }

        return (
            this.db.query<TotalsRow, [number]>(`${TOTALS_SQL} AND metric_id = ? GROUP BY metric_id`).get(id) ??
            undefined
        );
    }

    /**
     * Adds checked events in one transaction; with a cursor, the file's new read position is written in the same
     * transaction, so a crash or a second read never doubles an event.
     */
    insert(events: readonly StoredEvent[], cursor?: ReadCursor): number {
        this.write(() => this.writeEvents(events, cursor));
        return events.length;
    }

    /**
     * One spool chunk in one transaction: its definitions, its checkpoint upserts, its events and the file's new offset.
     * A crash leaves none of them, and the chunk is read again whole, so a replay never shows a half-applied chunk.
     * The dim indexes of its definitions are made after the commit, on the serialized migration path.
     */
    ingest(chunk: IngestChunk): number {
        const defined = this.write(() => {
            // A later definition of the same metric reads the dims the earlier one wrote, so the last one holds them all.
            const dimsById = new Map<number, string[]>();

            for (const definition of chunk.definitions) {
                try {
                    const { id, dims } = this.writeDefinition(definition);
                    dimsById.set(id, dims);
                } catch (error) {
                    if (!(error instanceof MetricsInputError)) {
                        throw error;
                    }

                    // A refused definition must not hold back the events of its file for ever.
                    log.warn(
                        { error, project: definition.project, metric: definition.metric },
                        "metrics definition refused"
                    );
                }
            }

            for (const checkpoint of chunk.checkpoints) {
                this.upsertCheckpoint(checkpoint, chunk.now);
            }

            this.writeEvents(chunk.events, chunk.cursor);
            return dimsById;
        });

        for (const [id, dims] of defined) {
            this.ensureDimIndexes(id, dims);
        }

        return chunk.events.length;
    }

    private writeEvents(events: readonly StoredEvent[], cursor: ReadCursor | undefined): void {
        for (const event of events) {
            const id = this.ensureMetricId(event.project, event.metric);
            const context =
                event.context === undefined
                    ? null
                    : (event.contextJson ?? SafeJSON.stringify(event.context, { strict: true }));
            this.insertEvent.run(id, event.at, event.value, SafeJSON.stringify(event.dims, { strict: true }), context);
        }

        if (cursor) {
            this.writeCursor.run(cursor.path, cursor.offset, cursor.lines, Date.now());
        }
    }

    query(asked: MetricQuery): MetricQueryResult {
        const started = performance.now();
        const marks = this.marksFor(asked);
        const query = resolveCheckpointBounds(asked, marks);
        const id = this.findMetricId(query.project, query.metric);
        const base = {
            project: query.project,
            metric: query.metric,
            groupBy: [...new Set(query.groupBy ?? [])],
            aggregates: query.aggregates?.length ? [...new Set(query.aggregates)] : (["count", "sum"] as const),
        };

        const names = [...new Set(query.context ?? [])].map(assertDimName);
        const { kept, fields } = this.contextFields(id, names);
        const sortsContext =
            query.sort?.by.startsWith(CONTEXT_SORT) === true &&
            names.includes(query.sort.by.slice(CONTEXT_SORT.length));
        // With context numbers the rows are sorted and limited after those are on them, so SQL gives every group.
        const sqlQuery = names.length > 0 && sortsContext ? { ...query, sort: undefined } : query;
        // Built even for an unknown metric, so a bad dim name or sort key is refused the same way.
        const built = buildAggregateSql(id ?? 1, sqlQuery, {
            ...this.aggregateOptions(id),
            checkpoints: marks,
            unlimited: names.length > 0,
        });
        const max = fields.filter((field) => field.how === "max").map((field) => field.name);
        const shown = names.length > 0 ? { context: names, ...(max.length ? { contextMax: max } : {}) } : {};

        if (id === undefined) {
            return {
                ...base,
                ...shown,
                aggregates: [...base.aggregates],
                rows: [],
                known: false,
                ms: performance.now() - started,
            };
        }

        const removed = this.removedDays(id, query);
        let rows: MetricQueryRow[];
        let notes: string[] | undefined;

        if (removed.length === 0) {
            const raw = this.db.query<Record<string, unknown>, typeof built.params>(built.sql).all(...built.params);
            rows = raw.map((row) => ({
                group: Object.fromEntries(built.groups.map((group) => [group.name, groupValue(row[group.alias])])),
                values: Object.fromEntries(
                    built.aggregates.map((aggregate) => [aggregate.name, numberOrNull(row[aggregate.alias])])
                ),
            }));

            if (names.length > 0) {
                const { declared } = this.aggregateOptions(id);
                const context = { metricId: id, query, groups: base.groupBy, marks, declared, fields, days: [] };
                addContext(this.db, rows, context);
                rows = sortRows(rows, query, { groups: base.groupBy, aggregates: base.aggregates });
            }
        } else {
            ({ rows, notes } = queryWithTotals(this.db, query, {
                metricId: id,
                removed,
                marks,
                groups: base.groupBy,
                aggregates: base.aggregates,
                declared: this.aggregateOptions(id).declared,
                fields,
                kept,
            }));
        }

        const spanned =
            base.groupBy.length === 1 && base.groupBy[0] === CHECKPOINT_GROUP
                ? this.withSpans(rows, { id, query, marks, removed })
                : rows;
        return {
            ...base,
            ...shown,
            aggregates: [...base.aggregates],
            rows: spanned,
            known: true,
            ms: performance.now() - started,
            ...(notes ? { notes } : {}),
        };
    }

    /** How each asked context number joins (the rule's `max`, else added up), and the names the rule keeps. */
    private contextFields(
        id: number | undefined,
        names: readonly string[]
    ): { kept: string[]; fields: ContextField[] } {
        const row =
            id === undefined || names.length === 0 || !this.hasKeep
                ? null
                : this.db
                      .query<{ keep_json: string | null }, [number]>("SELECT keep_json FROM metrics WHERE id = ?")
                      .get(id);
        const rule = producerKeepOf(row?.keep_json ?? null)?.context ?? {};
        return {
            kept: Object.keys(rule),
            fields: names.map((name) => ({ name, how: (Object.hasOwn(rule, name) ? rule[name] : undefined) ?? "sum" })),
        };
    }

    /** A file from before the keep rules has no `daily_state` table. */
    private removedDays(id: number, range: { since?: number; until?: number }): string[] {
        return this.hasKeep ? removedDaysIn(this.db, id, range) : [];
    }

    /**
     * A daily total holds each context number as the rule of its time joined it (`sum` or `max`). A removed day has no
     * events to total it again, so another way for a name such a total holds is refused.
     */
    private assertContextJoins(id: number, keep: MetricKeep): void {
        const row = this.db
            .query<{ keep_json: string | null }, [number]>("SELECT keep_json FROM metrics WHERE id = ?")
            .get(id);
        const before = producerKeepOf(row?.keep_json ?? null)?.context ?? {};

        for (const [name, how] of Object.entries(keep.context ?? {})) {
            if (Object.hasOwn(before, name) && before[name] === how) {
                continue;
            }

            const held = this.db
                .query<{ day: string }, [number, string]>(
                    `SELECT t.day AS day FROM daily_totals t
                     JOIN daily_state s ON s.metric_id = t.metric_id AND s.day = t.day
                     WHERE t.metric_id = ? AND s.removed_at IS NOT NULL AND json_type(t.context, ?) IS NOT NULL LIMIT 1`
                )
                .get(id, `$."${name}"`);

            if (held) {
                throw new MetricsInputError(
                    `context ${name} cannot change to ${how}: the totals of removed days such as ${held.day} were made another way. Use a new context name.`
                );
            }
        }
    }

    /**
     * Each checkpoint group's span and its count and sum per day: the spans differ in length, so a raw sum misleads.
     * An open start is the query's `since`, else the window's first event.
     */
    private withSpans(
        rows: readonly MetricQueryRow[],
        context: {
            id: number;
            query: Pick<MetricQuery, "since" | "until">;
            marks: readonly CheckpointMark[];
            removed: readonly string[];
        }
    ): MetricQueryRow[] {
        const windows = checkpointWindows(context.marks);
        const firstSql = buildFirstAtSql(context.id, context.query);
        const first = this.db
            .query<{ first: number | null }, typeof firstSql.params>(firstSql.sql)
            .get(...firstSql.params)?.first;
        const removedFrom = context.removed[0] === undefined ? undefined : dayStart(context.removed[0]);
        const firstAt = Math.min(first ?? Number.POSITIVE_INFINITY, removedFrom ?? Number.POSITIVE_INFINITY);
        const bounds = {
            since: context.query.since,
            until: context.query.until,
            firstAt: Number.isFinite(firstAt) ? firstAt : undefined,
            now: Date.now(),
        };

        return rows.map((row) => {
            const label = row.group[CHECKPOINT_GROUP];
            const window = typeof label === "string" ? windows.get(label) : undefined;

            if (!window) {
                return row;
            }

            const span = checkpointSpan(window, bounds);
            const perDay = Object.fromEntries(
                RATE_AGGREGATES.filter((name) => row.values[name] !== undefined).map((name) => {
                    const value = row.values[name];
                    return [name, span.days > 0 && typeof value === "number" ? value / span.days : null];
                })
            );
            return { ...row, span, perDay };
        });
    }

    /** The percentile mode and the metric's declared dims, whose indexes a query may name. */
    private aggregateOptions(id: number | undefined): AggregateOptions {
        const row =
            id === undefined
                ? null
                : this.db.query<{ dims_json: string }, [number]>("SELECT dims_json FROM metrics WHERE id = ?").get(id);
        return { percentiles: this.percentiles, declared: declaredDims(row?.dims_json ?? "[]") };
    }

    /** SQLite's plan for a query (`EXPLAIN QUERY PLAN`), one line per step: which index it reads. */
    plan(query: MetricQuery): string[] {
        const id = this.findMetricId(query.project, query.metric);

        if (id === undefined) {
            return [];
        }

        const built = buildAggregateSql(id, query, this.aggregateOptions(id));
        return this.db
            .query<{ detail: string }, typeof built.params>(`EXPLAIN QUERY PLAN ${built.sql}`)
            .all(...built.params)
            .map((row) => row.detail);
    }

    events(asked: MetricEventsQuery): MetricEventsResult {
        const marks = this.marksFor(asked);
        const query = resolveCheckpointBounds(asked, marks);
        const id = this.findMetricId(query.project, query.metric);
        const built = buildEventsSql(id ?? 1, query, marks);

        if (id === undefined) {
            return { project: query.project, metric: query.metric, known: false, rows: [] };
        }

        const rows = this.db
            .query<
                { id: number; at: number; value: number; dims: string; context: string | null },
                typeof built.params
            >(built.sql)
            .all(...built.params)
            .map(
                (row): MetricEventRow => ({
                    id: row.id,
                    at: row.at,
                    value: row.value,
                    dims: dimsOf(row.dims),
                    ...(row.context === null ? {} : { context: SafeJSON.parse(row.context, { strict: true }) }),
                    ...(query.withCheckpoint ? { checkpoint: checkpointAt(marks, row.at) } : {}),
                })
            );
        const removed = this.removedDays(id, query);
        const notes = removed.length
            ? [
                  `${removed.length} day(s) of this range (${daysText(removed)}) are removed: only their daily totals stay, so no single events are listed for them`,
              ]
            : undefined;
        return { project: query.project, metric: query.metric, known: true, rows, ...(notes ? { notes } : {}) };
    }

    /** Every project and metric, with its event count and its first and last event time. */
    catalog(): MetricCatalogEntry[] {
        const counts = new Map(
            this.db
                .query<MetricCounts & { metric_id: number }, []>(
                    "SELECT metric_id, COUNT(*) AS count, MIN(at) AS first, MAX(at) AS last FROM events GROUP BY metric_id"
                )
                .all()
                .map((row) => [row.metric_id, row])
        );
        const totals = new Map(
            this.hasKeep
                ? this.db
                      .query<TotalsRow, []>(`${TOTALS_SQL} GROUP BY metric_id`)
                      .all()
                      .map((row) => [row.metric_id, row])
                : []
        );
        return this.metricRows().map((row) => catalogEntryOf(row, counts.get(row.id), totals.get(row.id)));
    }

    private metricRows(): MetricRow[] {
        return this.db
            .query<MetricRow, []>(
                `SELECT ${this.metricColumns()} FROM metrics JOIN projects ON projects.id = metrics.project_id ORDER BY projects.name, metrics.name`
            )
            .all();
    }

    /** The metrics with a declared or set rule. */
    keepRules(): MetricKeepEntry[] {
        return this.metricRows()
            .filter((row) => row.keep_json !== null || row.keep_user !== null)
            .map((row) => {
                const keep = keepInForce(row.keep_json, row.keep_user);
                const producer = producerKeepOf(row.keep_json);
                const user = userKeepOf(row.keep_user);
                return {
                    project: row.project,
                    metric: row.name,
                    ...(keep ? { keep } : {}),
                    ...(producer ? { producer } : {}),
                    ...(user ? { user } : {}),
                };
            });
    }

    /**
     * Sets the owner's own rule over the producer's: a number of days, "forever", or "default" to follow the producer.
     * Days need a producer rule, since that says which dims a daily total keeps.
     */
    setKeep(project: string, metric: string, choice: MetricKeepChoice): MetricKeepEntry {
        const id = this.findMetricId(project, metric);

        if (id === undefined) {
            throw new MetricsInputError(`no metric ${project} / ${metric}`);
        }

        const row = this.db
            .query<{ keep_json: string | null }, [number]>("SELECT keep_json FROM metrics WHERE id = ?")
            .get(id);

        if (typeof choice === "number") {
            if (!Number.isInteger(choice) || choice < 1 || choice > MAX_KEEP_DAYS) {
                throw new MetricsInputError(`keep days is a whole number from 1 to ${MAX_KEEP_DAYS}`);
            }

            if (!producerKeepOf(row?.keep_json ?? null)) {
                throw new MetricsInputError(
                    `${project} / ${metric} declares no dims for its daily totals: declare them first with define --keep-days --keep-dim`
                );
            }
        }

        const user =
            choice === "default"
                ? null
                : SafeJSON.stringify({ days: choice === "forever" ? null : choice }, { strict: true });
        this.db.run("UPDATE metrics SET keep_user = ? WHERE id = ?", [user, id]);
        log.info({ project, metric, choice }, "metrics keep rule set by the owner");
        const entry = this.keepRules().find((each) => each.project === project && each.metric === metric);
        return entry ?? { project, metric };
    }

    /** The metrics with a rule in force, with their ids. */
    private ruled(): Array<{ id: number; project: string; metric: string; keep: MetricKeepInForce }> {
        if (!this.hasKeep) {
            return [];
        }

        return this.metricRows().flatMap((row) => {
            const keep = keepInForce(row.keep_json, row.keep_user);
            return keep ? [{ id: row.id, project: row.project, metric: row.name, keep }] : [];
        });
    }

    /**
     * The keep pass, and with `before` also the deletion of older events of the metrics without a rule. Each day is one
     * transaction, with a turn of the event loop between days, so other calls go on. A day whose totals do not agree
     * with its events is left as it is, its metric is skipped from there, and it is reported in `failed`.
     */
    async prune(options: PruneOptions = {}): Promise<MetricPruneResult> {
        const now = options.now ?? Date.now();
        const dryRun = options.dryRun === true;
        const result: MetricPruneResult = { dryRun, removed: 0, moved: 0, metrics: [], failed: [] };
        const ruled = this.ruled();

        for (const metric of ruled) {
            const days = planKeep(this.db, metric.id, { keep: metric.keep, now, before: options.before });

            if (days.length === 0) {
                continue;
            }

            result.metrics.push({ project: metric.project, metric: metric.metric, days });

            for (const plan of days) {
                if (dryRun) {
                    result.moved += plan.action === "total" ? 0 : plan.events;
                    continue;
                }

                try {
                    result.moved += applyKeepDay(this.db, {
                        metricId: metric.id,
                        keep: metric.keep,
                        plan,
                        now,
                        beforeCheck: options.beforeCheck,
                    });
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    log.error(
                        { error, project: metric.project, metric: metric.metric, day: plan.day },
                        "a metrics keep day failed; its events stay"
                    );
                    result.failed.push({ project: metric.project, metric: metric.metric, day: plan.day, message });
                    break;
                }

                await new Promise<void>((resolve) => setTimeout(resolve, 0));
            }
        }

        if (options.before !== undefined) {
            // Read again: a metric can gain a rule in one of the turns above, and its events must not go without totals.
            result.removed = this.deleteBefore(
                options.before,
                this.ruled().map((metric) => metric.id),
                dryRun
            );
        }

        log.debug({ ...result, metrics: result.metrics.length, failed: result.failed.length }, "metrics pruned");
        return result;
    }

    /** Deletes (or, dry, counts) the events before `before` of every metric but the ones with a rule. */
    private deleteBefore(before: number, ruled: readonly number[], dryRun: boolean): number {
        const except = ruled.length ? ` AND metric_id NOT IN (${ruled.map(() => "?").join(", ")})` : "";
        const params = [Math.floor(before), ...ruled];

        if (dryRun) {
            const row = this.db
                .query<{ count: number }, number[]>(`SELECT COUNT(*) AS count FROM events WHERE at < ?${except}`)
                .get(...params);
            return row?.count ?? 0;
        }

        return this.db.run(`DELETE FROM events WHERE at < ?${except}`, params).changes;
    }

    /**
     * Rebuilds the file (`VACUUM`) when at least a fifth of its pages are free. It refuses when the disk has less than
     * twice the kept size free, since the rebuild writes a second copy.
     */
    compact(options: { freeBytes?: number } = {}): MetricCompactResult {
        const sizeOf = () =>
            [this.path, `${this.path}-wal`].reduce(
                (sum, path) => sum + (existsSync(path) ? statSync(path).size : 0),
                0
            );
        const pragma = (name: string) =>
            Number(Object.values(this.db.query<Record<string, number>, []>(`PRAGMA ${name}`).get() ?? {})[0] ?? 0);
        const before = sizeOf();
        const pages = pragma("page_count");
        const free = pragma("freelist_count");

        if (pages === 0 || free / pages < COMPACT_FREE_SHARE) {
            return {
                done: false,
                freedBytes: 0,
                sizeBytes: before,
                reason: `only ${pages ? Math.round((free / pages) * 100) : 0}% of the file's pages are free (a rebuild starts at ${COMPACT_FREE_SHARE * 100}%)`,
            };
        }

        const kept = (pages - free) * pragma("page_size");
        let available = options.freeBytes;

        if (available === undefined) {
            const disk = statfsSync(dirname(this.path));
            available = disk.bavail * disk.bsize;
        }

        if (available < 2 * kept) {
            return {
                done: false,
                freedBytes: 0,
                sizeBytes: before,
                reason: `the disk has ${available} bytes free, less than twice the ${kept} bytes the rebuild keeps`,
            };
        }

        this.db.run("VACUUM");
        this.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
        const after = sizeOf();
        log.info({ before, after }, "metrics store compacted");
        return { done: true, freedBytes: Math.max(0, before - after), sizeBytes: after };
    }

    spoolFile(path: string): SpoolFileState | undefined {
        const row = this.db
            .query<{ path: string; offset: number; lines: number; updated_at: number }, [string]>(
                "SELECT path, offset, lines, updated_at FROM spool_files WHERE path = ?"
            )
            .get(path);
        return row ? { path: row.path, offset: row.offset, lines: row.lines, updatedAt: row.updated_at } : undefined;
    }

    spoolFiles(): SpoolFileState[] {
        return this.db
            .query<{ path: string; offset: number; lines: number; updated_at: number }, []>(
                "SELECT path, offset, lines, updated_at FROM spool_files ORDER BY path"
            )
            .all()
            .map((row) => ({ path: row.path, offset: row.offset, lines: row.lines, updatedAt: row.updated_at }));
    }

    /** Forgets a spool file that was read to its end and deleted. */
    forgetSpoolFile(path: string): void {
        this.db.run("DELETE FROM spool_files WHERE path = ?", [path]);
    }

    /** The number of events in the store, for `status`. */
    eventCount(): number {
        return this.db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM events").get()?.count ?? 0;
    }
}
