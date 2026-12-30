import type { SQLQueryBindings } from "bun:sqlite";
import { SafeJSON } from "@genesiscz/utils/json";
import { beforeLabel, type CheckpointMark, checkpointWindows, NO_CHECKPOINT } from "./checkpoints";
import { assertDimName, MetricsInputError } from "./dims";
import { BUCKETS_PER_OCTAVE } from "./histogram";
import {
    CHECKPOINT_GROUP,
    METRIC_AGGREGATES,
    type MetricAggregate,
    type MetricEventsQuery,
    type MetricFilter,
    type MetricQuery,
    type MetricWhere,
    TIME_GROUPS,
    type TimeGroup,
} from "./types";

/**
 * Every SQL text built from a request lives here. A dim name enters SQL only after `assertDimName`, a metric id only
 * as a safe integer, and every value as a bound parameter. The metric id is written into the text, not bound, so the
 * planner can use a declared dim's partial index (`WHERE metric_id = <id>`).
 */

export const DEFAULT_QUERY_LIMIT = 50;
export const DEFAULT_EVENTS_LIMIT = 20;
export const MAX_LIMIT = 10_000;

/** How percentiles are computed: SQLite's `percentile()` where it is built in, else a window function. */
export type PercentileMode = "native" | "window";

export interface BuiltSql {
    sql: string;
    params: SQLQueryBindings[];
}

export interface AggregateSql extends BuiltSql {
    groups: Array<{ name: string; alias: string }>;
    aggregates: Array<{ name: MetricAggregate; alias: string }>;
}

function metricIdText(metricId: number): string {
    if (!Number.isSafeInteger(metricId) || metricId < 1) {
        throw new Error(`metric id ${metricId} is not a positive integer`);
    }

    return String(metricId);
}

/** The expression a dim is read by: the same text in a query and in its index, so the planner matches them. */
export function dimExpr(dim: string): string {
    return `json_extract(dims, '$.${assertDimName(dim)}')`;
}

/** The index name of a declared dim: the dim in hex, since SQLite index names ignore case and dim names do not. */
export function dimIndexName(metricId: number, dim: string): string {
    return `events_m${metricIdText(metricId)}_d${Buffer.from(assertDimName(dim)).toString("hex")}`;
}

/**
 * The partial expression index of one declared dim of one metric. It carries `at` and `value`, so a group by the dim
 * (with a time window) reads the index alone: at 1 M events 49 ms against 835 ms for the dim alone (benchmark,
 * `scripts/benchmarks/metrics/`), where every row's dims JSON was parsed again.
 */
export function dimIndexSql(metricId: number, dim: string): string {
    return `CREATE INDEX IF NOT EXISTS ${dimIndexName(metricId, dim)} ON events(${dimExpr(dim)}, at, value) WHERE metric_id = ${metricIdText(metricId)}`;
}

/**
 * The index a query must read: a declared dim's index when the query groups by that dim and touches no other dim,
 * so it reads only index columns. SQLite's planner without statistics picks the `(metric_id, at)` index there and
 * parses each row's JSON (731 ms against 49 ms at 1 M events).
 */
function indexHint(metricId: number, query: MetricQuery, declared: readonly string[]): string {
    const first = query.groupBy?.find((name) => !readsTimeOnly(name));
    const touched = new Set([
        ...(query.groupBy ?? []).filter((name) => !readsTimeOnly(name)),
        ...(query.where ?? []).map((where) => where.dim).filter((dim) => !readsTimeOnly(dim)),
    ]);

    if (!first || touched.size !== 1 || !declared.includes(first)) {
        return "";
    }

    return ` INDEXED BY ${dimIndexName(metricId, first)}`;
}

function isTimeGroup(name: string): name is TimeGroup {
    return Object.hasOwn(TIME_GROUPS, name);
}

function isCheckpointGroup(name: string): boolean {
    return name === CHECKPOINT_GROUP;
}

/** A time bucket and the checkpoint read only `at`, so a declared dim's index (which carries `at`) still answers. */
function readsTimeOnly(name: string): boolean {
    return isTimeGroup(name) || isCheckpointGroup(name);
}

/**
 * The label of the checkpoint an event falls under, as `checkpointAt` computes it: the latest checkpoint at or before
 * its time, `(before <first>)`, or `(none)`. Times and names are bound parameters, pushed in text order.
 */
function checkpointExpr(marks: readonly CheckpointMark[], params: SQLQueryBindings[]): string {
    const first = marks[0];

    if (!first) {
        params.push(NO_CHECKPOINT);
        return "?";
    }

    const whens = [...marks].reverse().map((mark) => {
        params.push(Math.floor(mark.at), mark.name);
        return "WHEN at >= ? THEN ?";
    });
    params.push(beforeLabel(first.name));
    return `(CASE ${whens.join(" ")} ELSE ? END)`;
}

function groupExpr(name: string, marks: readonly CheckpointMark[], params: SQLQueryBindings[]): string {
    if (isTimeGroup(name)) {
        const size = TIME_GROUPS[name];
        return `((at / ${size}) * ${size})`;
    }

    if (isCheckpointGroup(name)) {
        return checkpointExpr(marks, params);
    }

    return dimExpr(name);
}

function bindable(value: unknown, dim: string): SQLQueryBindings {
    if (typeof value === "boolean") {
        return value ? 1 : 0;
    }

    if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
        return value;
    }

    throw new MetricsInputError(`where ${dim}: ${SafeJSON.stringify(value)} is not a string, number or boolean`);
}

/**
 * `checkpoint = <name>` reads the checkpoint's time range, so the `(metric_id, at)` index answers it; any other
 * operator, and a label such as `(before v1)`, compares the label expression.
 */
function checkpointWhere(where: MetricWhere, marks: readonly CheckpointMark[], params: SQLQueryBindings[]): string {
    const index = where.op === "=" ? marks.findIndex((mark) => mark.name === where.value) : -1;
    const mark = marks[index];

    if (mark) {
        const next = marks[index + 1];
        params.push(Math.floor(mark.at));

        if (!next) {
            return "at >= ?";
        }

        params.push(Math.floor(next.at));
        return "(at >= ? AND at < ?)";
    }

    if (where.op === "=" && typeof where.value === "string" && !checkpointWindows(marks).has(where.value)) {
        throw new MetricsInputError(
            `where checkpoint = ${SafeJSON.stringify(where.value)}: no such checkpoint in this project (${[...checkpointWindows(marks).keys()].join(", ")})`
        );
    }

    return whereClause(where, params, checkpointExpr(marks, params));
}

function whereClause(where: MetricWhere, params: SQLQueryBindings[], dimText?: string): string {
    const expr = dimText ?? dimExpr(where.dim);
    const { value } = where;

    switch (where.op) {
        case "=":
        case "!=": {
            if (Array.isArray(value)) {
                throw new MetricsInputError(`where ${where.dim} ${where.op}: one value, or use "in" for a list`);
            }

            if (value === null) {
                return `${expr} ${where.op === "=" ? "IS NULL" : "IS NOT NULL"}`;
            }

            params.push(bindable(value, where.dim));
            return where.op === "=" ? `${expr} = ?` : `${expr} IS NOT ?`;
        }
        case "in": {
            const list = Array.isArray(value) ? value : [value];

            if (list.length === 0) {
                throw new MetricsInputError(`where ${where.dim} in: an empty list matches nothing`);
            }

            params.push(...list.map((each) => bindable(each, where.dim)));
            return `${expr} IN (${list.map(() => "?").join(", ")})`;
        }
        case "glob": {
            if (typeof value !== "string") {
                throw new MetricsInputError(`where ${where.dim} glob: the pattern is a string`);
            }

            params.push(value);
            return `${expr} GLOB ?`;
        }
        default: {
            const never: never = where.op;
            throw new MetricsInputError(`unknown where operator ${String(never)}`);
        }
    }
}

function filterSql(
    metricId: number,
    filter: Pick<MetricFilter, "since" | "until" | "where">,
    marks: readonly CheckpointMark[],
    params: SQLQueryBindings[]
): string {
    const clauses = [`metric_id = ${metricIdText(metricId)}`];

    if (filter.since !== undefined) {
        clauses.push("at >= ?");
        params.push(Math.floor(filter.since));
    }

    if (filter.until !== undefined) {
        clauses.push("at < ?");
        params.push(Math.floor(filter.until));
    }

    for (const where of filter.where ?? []) {
        clauses.push(isCheckpointGroup(where.dim) ? checkpointWhere(where, marks, params) : whereClause(where, params));
    }

    return clauses.join(" AND ");
}

export function queryLimitOf(limit: number | undefined, fallback: number = DEFAULT_QUERY_LIMIT): number {
    return limitOf(limit, fallback);
}

function limitOf(limit: number | undefined, fallback: number): number {
    if (limit === undefined) {
        return fallback;
    }

    if (!Number.isInteger(limit) || limit < 1) {
        throw new MetricsInputError(`limit ${limit} is not a positive whole number`);
    }

    return Math.min(limit, MAX_LIMIT);
}

export function percentileOf(aggregate: MetricAggregate): number | undefined {
    return aggregate.startsWith("p") ? Number(aggregate.slice(1)) : undefined;
}

function simpleAggregate(aggregate: MetricAggregate): string {
    switch (aggregate) {
        case "count":
            return "COUNT(*)";
        case "sum":
            return "SUM(value)";
        case "avg":
            return "AVG(value)";
        case "min":
            return "MIN(value)";
        case "max":
            return "MAX(value)";
        default:
            return `percentile(value, ${percentileOf(aggregate)})`;
    }
}

/**
 * A continuous percentile over the ranked rows of `ranked` (rank `r` from 0, group size `n`), as SQLite's own
 * `percentile()` computes it: the value at position (n - 1) * p, interpolated between its two neighbours.
 */
function windowPercentile(percent: number): string {
    const position = `(((n - 1) * ${percent}) / 100.0)`;
    const low = `CAST(${position} AS INTEGER)`;
    const fraction = `(${position} - ${low})`;
    return `SUM(CASE WHEN r = ${low} THEN value * (1 - ${fraction}) WHEN r = ${low} + 1 THEN value * ${fraction} ELSE 0 END)`;
}

function sortSql(query: MetricQuery, built: Pick<AggregateSql, "groups" | "aggregates">): string {
    const aliases = new Map<string, string>([
        ...built.groups.map((group) => [group.name, group.alias] as const),
        ...built.aggregates.map((aggregate) => [aggregate.name, aggregate.alias] as const),
    ]);

    if (query.sort) {
        const alias = aliases.get(query.sort.by);

        if (!alias) {
            throw new MetricsInputError(
                `sort by ${SafeJSON.stringify(query.sort.by)}: not a group key or an aggregate of this query (${[...aliases.keys()].join(", ")})`
            );
        }

        return `${alias} ${query.sort.descending ? "DESC" : "ASC"}`;
    }

    const fallback = built.aggregates.find((aggregate) => aggregate.name === "sum") ?? built.aggregates[0];
    return `${fallback?.alias ?? "a_count"} DESC`;
}

/** How the store answers: its percentile function, the metric's declared (indexed) dims, the project's checkpoints. */
export interface AggregateOptions {
    percentiles: PercentileMode;
    declared: readonly string[];
    /** Sorted by time; read only when the query names `checkpoint`. */
    checkpoints?: readonly CheckpointMark[];
    /** Every group, for a caller that sorts and limits after it added to the rows. */
    unlimited?: boolean;
}

/** Whether a query or an events read names the checkpoint, so the store reads the project's checkpoints first. */
export function namesCheckpoint(filter: MetricFilter & { groupBy?: string[]; withCheckpoint?: boolean }): boolean {
    return (
        filter.withCheckpoint === true ||
        filter.sinceCheckpoint !== undefined ||
        filter.untilCheckpoint !== undefined ||
        (filter.groupBy ?? []).some(isCheckpointGroup) ||
        (filter.where ?? []).some((where) => isCheckpointGroup(where.dim))
    );
}

/**
 * The most checkpoint spans read as UNION ALL arms. SQLite refuses a compound SELECT of more than 500 terms
 * (SQLITE_MAX_COMPOUND_SELECT), so a project with more checkpoints takes the one-pass CASE grouping instead.
 */
const MAX_SPAN_ARMS = 200;

/**
 * A group by `checkpoint` (with time buckets at most) as one SELECT per checkpoint span, joined by UNION ALL: each
 * reads its time range from the `(metric_id, at)` index and needs no sort of the whole metric. At 1 M events and 5
 * checkpoints that is 32 ms against 218 ms for one pass that groups by the label (benchmark, 2026-11-11).
 */
function checkpointRangeSql(context: {
    metricId: number;
    query: MetricQuery;
    marks: readonly CheckpointMark[];
    windows: ReturnType<typeof checkpointWindows>;
    groups: ReadonlyArray<{ name: string; alias: string }>;
    aggregates: ReadonlyArray<{ name: MetricAggregate; alias: string }>;
    order: string;
    limit: number;
}): BuiltSql {
    const params: SQLQueryBindings[] = [];
    const buckets = context.groups.filter((group) => !isCheckpointGroup(group.name));
    const arms = [...context.windows].map(([label, window]) => {
        const select = [
            ...context.groups.map((group) => {
                if (isCheckpointGroup(group.name)) {
                    params.push(label);
                    return `? AS ${group.alias}`;
                }

                return `${groupExpr(group.name, context.marks, params)} AS ${group.alias}`;
            }),
            ...context.aggregates.map((aggregate) => `${simpleAggregate(aggregate.name)} AS ${aggregate.alias}`),
        ].join(", ");
        const clauses = [filterSql(context.metricId, context.query, context.marks, params)];

        if (window.from !== undefined) {
            clauses.push("at >= ?");
            params.push(Math.floor(window.from));
        }

        if (window.to !== undefined) {
            clauses.push("at < ?");
            params.push(Math.floor(window.to));
        }

        // Without a GROUP BY an aggregate answers one row even for no events; HAVING drops an empty span.
        const grouping = buckets.length
            ? ` GROUP BY ${buckets.map((group) => groupExpr(group.name, context.marks, params)).join(", ")}`
            : " HAVING COUNT(*) > 0";
        return `SELECT ${select} FROM events WHERE ${clauses.join(" AND ")}${grouping}`;
    });
    params.push(context.limit);
    return {
        sql: `SELECT * FROM (${arms.join(" UNION ALL ")}) ORDER BY ${context.order} LIMIT ?`,
        params,
    };
}

/** The SQL of one `query`: filter, group by dims and time buckets, aggregates, sort and limit. */
export function buildAggregateSql(metricId: number, query: MetricQuery, options: AggregateOptions): AggregateSql {
    const { percentiles } = options;
    const marks = options.checkpoints ?? [];
    const groupNames = [...new Set(query.groupBy ?? [])];
    const aggregateNames = [...new Set(query.aggregates?.length ? query.aggregates : (["count", "sum"] as const))];

    for (const name of aggregateNames) {
        if (!METRIC_AGGREGATES.includes(name)) {
            throw new MetricsInputError(`unknown aggregate ${SafeJSON.stringify(name)}`);
        }
    }

    for (const name of groupNames) {
        if (!readsTimeOnly(name)) {
            assertDimName(name);
        }
    }

    const aggregates = aggregateNames.map((name) => ({ name, alias: `a_${name}` }));
    const aliases = groupNames.map((name, index) => ({ name, alias: `g${index}` }));
    const order = sortSql(query, { groups: aliases, aggregates });
    // SQLite reads a negative LIMIT as none.
    const limit = options.unlimited ? -1 : limitOf(query.limit, DEFAULT_QUERY_LIMIT);
    const needsWindow = percentiles === "window" && aggregates.some((aggregate) => percentileOf(aggregate.name));

    const windows =
        !needsWindow && groupNames.some(isCheckpointGroup) && groupNames.every(readsTimeOnly)
            ? checkpointWindows(marks)
            : undefined;

    if (windows && windows.size <= MAX_SPAN_ARMS) {
        const built = checkpointRangeSql({
            metricId,
            query,
            marks,
            windows,
            groups: aliases,
            aggregates,
            order,
            limit,
        });
        return { ...built, groups: aliases, aggregates };
    }

    // The SELECT list comes first in the text, so its parameters (the checkpoint labels) are bound first.
    const params: SQLQueryBindings[] = [];
    const groups = aliases.map(({ name, alias }) => {
        const expr = groupExpr(name, marks, params);
        // A checkpoint label is grouped by its alias, so its bound parameters are written once.
        return { name, alias, expr, ref: isCheckpointGroup(name) ? alias : expr };
    });
    const where = filterSql(metricId, query, marks, params);
    const groupList = groups.map((group) => group.alias).join(", ");
    const from = `events${indexHint(metricId, query, options.declared)}`;
    let sql: string;

    if (!needsWindow) {
        const select = [
            ...groups.map((group) => `${group.expr} AS ${group.alias}`),
            ...aggregates.map((aggregate) => `${simpleAggregate(aggregate.name)} AS ${aggregate.alias}`),
        ].join(", ");
        const groupBy = groups.length ? ` GROUP BY ${groups.map((group) => group.ref).join(", ")}` : "";
        sql = `SELECT ${select} FROM ${from} WHERE ${where}${groupBy} ORDER BY ${order} LIMIT ?`;
    } else {
        const base = [...groups.map((group) => `${group.expr} AS ${group.alias}`), "value"].join(", ");
        const partition = groups.length ? `PARTITION BY ${groupList} ` : "";
        const select = [
            ...groups.map((group) => group.alias),
            ...aggregates.map((aggregate) => {
                const percent = percentileOf(aggregate.name);
                return `${percent === undefined ? simpleAggregate(aggregate.name) : windowPercentile(percent)} AS ${aggregate.alias}`;
            }),
        ].join(", ");
        const groupBy = groups.length ? ` GROUP BY ${groupList}` : "";
        sql =
            `WITH base AS (SELECT ${base} FROM ${from} WHERE ${where}), ` +
            `ranked AS (SELECT *, ROW_NUMBER() OVER (${partition}ORDER BY value) - 1 AS r, COUNT(*) OVER (${partition.trim()}) AS n FROM base) ` +
            `SELECT ${select} FROM ranked${groupBy} ORDER BY ${order} LIMIT ?`;
    }

    params.push(limit);
    return { sql, params, groups: aliases, aggregates };
}

/** The first event's time in a time window, for the open start of a checkpoint span; `where` is not applied. */
export function buildFirstAtSql(metricId: number, window: { since?: number; until?: number }): BuiltSql {
    const params: SQLQueryBindings[] = [];
    return { sql: `SELECT MIN(at) AS first FROM events WHERE ${filterSql(metricId, window, [], params)}`, params };
}

/** The SQL of one `events` call: the single events with their context, newest first. */
export function buildEventsSql(
    metricId: number,
    query: MetricEventsQuery,
    checkpoints: readonly CheckpointMark[] = []
): BuiltSql {
    const params: SQLQueryBindings[] = [];
    const where = filterSql(metricId, query, checkpoints, params);
    params.push(limitOf(query.limit, DEFAULT_EVENTS_LIMIT));
    return {
        sql: `SELECT id, at, value, dims, context FROM events WHERE ${where} ORDER BY at DESC, id DESC LIMIT ?`,
        params,
    };
}

/** The group value of a dim, an hour or a checkpoint that a daily total cannot tell. */
export const NOT_KEPT = "(not kept)";

/** The histogram key of `value`, as `bucketKey` of `histogram.ts` computes it. */
const BUCKET_EXPR = `CASE WHEN value > 0 THEN '+' || CAST(floor(log2(value) * ${BUCKETS_PER_OCTAVE}) AS INTEGER) WHEN value < 0 THEN '-' || CAST(floor(log2(-value) * ${BUCKETS_PER_OCTAVE}) AS INTEGER) ELSE '0' END`;

/** A kept dim name as a JSON path: the same check as every other dim name in SQL text. */
function jsonPath(name: string): string {
    return `'$.${assertDimName(name)}'`;
}

function groupBySql(names: readonly string[]): string {
    return names.length ? ` GROUP BY ${names.join(", ")}` : " HAVING COUNT(*) > 0";
}

/** What the answer over removed days merges from: the groups' count, sum, min and max, or their histogram counts. */
export type PartKind = "values" | "buckets";

/**
 * The single events of a query that also reads daily totals: the same filters and group keys as `buildAggregateSql`,
 * without its sort and limit, since the two parts are merged before those apply. Aliases are `g0`, `g1`, …, then
 * `count`, `sum`, `min`, `max`, and with buckets `bucket`, one row per group and bucket.
 */
export function buildRawPartSql(
    metricId: number,
    query: MetricQuery,
    context: {
        groups: readonly string[];
        marks: readonly CheckpointMark[];
        kind: PartKind;
        declared: readonly string[];
    }
): BuiltSql {
    const params: SQLQueryBindings[] = [];
    const groups = context.groups.map((name, index) => `${groupExpr(name, context.marks, params)} AS g${index}`);
    const refs = context.groups.map((_, index) => `g${index}`);
    // With buckets the values come along, so the events are read once for both.
    const select = ["COUNT(*) AS count", "SUM(value) AS sum", "MIN(value) AS min", "MAX(value) AS max"];

    if (context.kind === "buckets") {
        select.push(`${BUCKET_EXPR} AS bucket`);
    }
    const where = filterSql(metricId, query, context.marks, params);
    const by = context.kind === "values" ? refs : [...refs, "bucket"];
    return {
        sql: `SELECT ${[...groups, ...select].join(", ")} FROM events${indexHint(metricId, query, context.declared)} WHERE ${where}${groupBySql(by)}`,
        params,
    };
}

/** A removed day of a query: its UTC day and the checkpoint label it falls under (`NOT_KEPT` when one cuts it). */
export interface TotalsDay {
    day: string;
    label: string;
}

/**
 * The daily totals of the removed days a query covers, grouped as the query asks. A group key the totals cannot tell
 * reads `(not kept)`. A `where` on a dim a total does not hold leaves that total out; the checkpoint filter is
 * applied to the days before this call.
 */
export function buildTotalsPartSql(
    metricId: number,
    query: MetricQuery,
    context: { groups: readonly string[]; days: readonly TotalsDay[]; kind: PartKind }
): BuiltSql {
    const { groups, clauses, params } = totalsScope(metricId, query, context);
    const refs = context.groups.map((_, index) => `g${index}`);
    const select =
        context.kind === "values"
            ? ["SUM(count) AS count", "SUM(sum) AS sum", "MIN(min) AS min", "MAX(max) AS max"]
            : ["bucket.key AS bucket", "SUM(bucket.value) AS count"];
    const from = context.kind === "values" ? "daily_totals" : "daily_totals, json_each(histogram) AS bucket";
    const by = context.kind === "values" ? refs : [...refs, "bucket"];
    return {
        sql: `SELECT ${[...groups, ...select].join(", ")} FROM ${from} WHERE ${clauses.join(" AND ")}${groupBySql(by)}`,
        params,
    };
}

/** The group keys, the filters and their parameters that every read of the daily totals shares. */
function totalsScope(
    metricId: number,
    query: MetricQuery,
    context: { groups: readonly string[]; days: readonly TotalsDay[] }
): { groups: string[]; clauses: string[]; params: SQLQueryBindings[] } {
    const params: SQLQueryBindings[] = [];
    const groups = context.groups.map((name, index) => {
        if (name === CHECKPOINT_GROUP) {
            const whens = context.days.map((each) => {
                params.push(each.day, each.label);
                return "WHEN ? THEN ?";
            });
            return `CASE day ${whens.join(" ")} END AS g${index}`;
        }

        if (name === "time:day") {
            return `unixepoch(day) * 1000 AS g${index}`;
        }

        if (isTimeGroup(name)) {
            params.push(NOT_KEPT);
            return `? AS g${index}`;
        }

        params.push(NOT_KEPT);
        return `CASE WHEN json_type(dims, ${jsonPath(name)}) IS NULL THEN ? ELSE ${dimExpr(name)} END AS g${index}`;
    });
    const clauses = [`metric_id = ${metricIdText(metricId)}`, `day IN (${context.days.map(() => "?").join(", ")})`];
    params.push(...context.days.map((each) => each.day));

    for (const where of query.where ?? []) {
        if (!isCheckpointGroup(where.dim)) {
            clauses.push(`json_type(dims, ${jsonPath(where.dim)}) IS NOT NULL`, whereClause(where, params));
        }
    }

    return { groups, clauses, params };
}

/** A context number of a query and how its values join: added up, or the largest. */
export interface ContextField {
    name: string;
    how: "sum" | "max";
}

/** The query's context numbers of the single events per group, as `c0`, `c1`, …; only integers and reals count. */
export function buildContextSql(
    metricId: number,
    query: MetricQuery,
    context: {
        groups: readonly string[];
        marks: readonly CheckpointMark[];
        declared: readonly string[];
        fields: readonly ContextField[];
    }
): BuiltSql {
    const params: SQLQueryBindings[] = [];
    const groups = context.groups.map((name, index) => `${groupExpr(name, context.marks, params)} AS g${index}`);
    const select = context.fields.map((field, index) => {
        const path = jsonPath(field.name);
        const value = `CASE WHEN json_type(context, ${path}) IN ('integer', 'real') THEN json_extract(context, ${path}) END`;
        return `${field.how === "sum" ? "SUM" : "MAX"}(${value}) AS c${index}`;
    });
    const where = filterSql(metricId, query, context.marks, params);
    const refs = context.groups.map((_, index) => `g${index}`);
    return {
        sql: `SELECT ${[...groups, ...select].join(", ")} FROM events${indexHint(metricId, query, context.declared)} WHERE ${where}${groupBySql(refs)}`,
        params,
    };
}

/** The same numbers out of the daily totals' `context`, under the same group keys and filters as their values. */
export function buildTotalsContextSql(
    metricId: number,
    query: MetricQuery,
    context: { groups: readonly string[]; days: readonly TotalsDay[]; fields: readonly ContextField[] }
): BuiltSql {
    const { groups, clauses, params } = totalsScope(metricId, query, context);
    const select = context.fields.map(
        (field, index) =>
            `${field.how === "sum" ? "SUM" : "MAX"}(json_extract(context, ${jsonPath(field.name)})) AS c${index}`
    );
    const refs = context.groups.map((_, index) => `g${index}`);
    return {
        sql: `SELECT ${[...groups, ...select].join(", ")} FROM daily_totals WHERE ${clauses.join(" AND ")}${groupBySql(refs)}`,
        params,
    };
}

/** How many of those days' totals hold a context number at all. */
export function buildContextDaysSql(metricId: number, name: string, days: readonly TotalsDay[]): BuiltSql {
    return {
        sql: `SELECT COUNT(DISTINCT day) AS days FROM daily_totals WHERE metric_id = ${metricIdText(metricId)} AND day IN (${days.map(() => "?").join(", ")}) AND json_type(context, ${jsonPath(name)}) IS NOT NULL`,
        params: days.map((each) => each.day),
    };
}

/** How many of those days' totals do not hold `dim`, for the note of a `where` that leaves them out. */
export function buildUnkeptDaysSql(metricId: number, dim: string, days: readonly TotalsDay[]): BuiltSql {
    return {
        sql: `SELECT COUNT(DISTINCT day) AS days FROM daily_totals WHERE metric_id = ${metricIdText(metricId)} AND day IN (${days.map(() => "?").join(", ")}) AND json_type(dims, ${jsonPath(dim)}) IS NULL`,
        params: days.map((each) => each.day),
    };
}

/** Whether a day's checkpoint label passes one `where checkpoint` filter, by the same operators as for events. */
export function buildLabelWhereSql(where: MetricWhere, label: string): BuiltSql {
    const params: SQLQueryBindings[] = [label];
    return { sql: `SELECT (${whereClause(where, params, "?")}) AS ok`, params };
}

/**
 * One day of single events summed by its kept dims and histogram bucket: what its totals are written from. `c0`,
 * `c1`, … are the kept context numbers, in the order of `context`.
 */
export function buildDayTotalsSql(
    metricId: number,
    window: { from: number; to: number },
    keep: { dims: readonly string[]; context?: Record<string, "sum" | "max"> }
): BuiltSql {
    const dims = [...keep.dims].sort().map((name) => `'${assertDimName(name)}', ${dimExpr(name)}`);
    const context = Object.entries(keep.context ?? {}).map(([name, how], index) => {
        const path = jsonPath(name);
        const value = `CASE WHEN json_type(context, ${path}) IN ('integer', 'real') THEN json_extract(context, ${path}) END`;
        return `${how === "sum" ? "SUM" : "MAX"}(${value}) AS c${index}`;
    });
    const select = [
        `json_object(${dims.join(", ")}) AS dims`,
        `${BUCKET_EXPR} AS bucket`,
        "COUNT(*) AS count",
        "SUM(value) AS sum",
        "MIN(value) AS min",
        "MAX(value) AS max",
        ...context,
    ];
    return {
        sql: `SELECT ${select.join(", ")} FROM events WHERE metric_id = ${metricIdText(metricId)} AND at >= ? AND at < ? GROUP BY 1, 2`,
        params: [window.from, window.to],
    };
}
