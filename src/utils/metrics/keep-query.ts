import type { Database } from "bun:sqlite";
import { SafeJSON } from "@genesiscz/utils/json";
import { type CheckpointMark, checkpointAt } from "./checkpoints";
import { addHistogram, type Histogram, histogramPercentile } from "./histogram";
import { DAY_MS, dayName, dayStart } from "./keep";
import {
    type BuiltSql,
    buildContextDaysSql,
    buildContextSql,
    buildLabelWhereSql,
    buildRawPartSql,
    buildTotalsContextSql,
    buildTotalsPartSql,
    buildUnkeptDaysSql,
    type ContextField,
    NOT_KEPT,
    type PartKind,
    percentileOf,
    queryLimitOf,
    type TotalsDay,
} from "./sql";
import { CHECKPOINT_GROUP, type DimValue, type MetricAggregate, type MetricQuery, type MetricQueryRow } from "./types";

/**
 * A query over a range with removed days: the single events that are left and the daily totals of the removed days,
 * each grouped by SQL, merged here by group, then sorted and limited as the SQL of a plain query does.
 */

/** The removed days of a metric that touch `[since, until)`, oldest first. */
export function removedDaysIn(db: Database, metricId: number, range: { since?: number; until?: number }): string[] {
    // A day touches the range when it ends after `since` and starts before `until`. Day names sort as time does.
    const first = range.since === undefined ? undefined : dayOf(range.since);
    const last = range.until === undefined ? undefined : dayOf(Math.ceil(range.until) - 1);
    const bounds = [first === undefined ? "" : " AND day >= ?", last === undefined ? "" : " AND day <= ?"].join("");
    return db
        .query<{ day: string }, (number | string)[]>(
            `SELECT day FROM daily_state WHERE metric_id = ? AND removed_at IS NOT NULL${bounds} ORDER BY day`
        )
        .all(metricId, ...[first, last].filter((day) => day !== undefined))
        .map((row) => row.day);
}

/** The UTC day of an epoch ms, held inside the years a day name can spell. */
function dayOf(ms: number): string {
    return dayName(Math.floor(Math.min(Math.max(ms, 0), Date.UTC(9999, 11, 31)) / DAY_MS));
}

/** The days a note names: the first and the last of them. */
export function daysText(days: readonly string[]): string {
    return days.length === 1 ? (days[0] ?? "") : `${days[0]} to ${days[days.length - 1]}`;
}

interface Group {
    values: DimValue[];
    count: number;
    sum: number;
    min: number | null;
    max: number | null;
    histogram: Histogram;
}

function groupValueOf(value: unknown): DimValue {
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : null;
}

function keyOf(values: readonly DimValue[]): string {
    // Quoted, so no character of a value can pass for the separator between two values.
    return SafeJSON.stringify(values.map((value) => [typeof value, String(value)]));
}

/** SQLite's order of one column: NULL, then numbers, then text. */
function compare(a: DimValue | undefined, b: DimValue | undefined): number {
    const rank = (value: DimValue | undefined) =>
        value === null || value === undefined ? 0 : typeof value === "string" ? 2 : 1;
    const byRank = rank(a) - rank(b);

    if (byRank !== 0 || rank(a) === 0) {
        return byRank;
    }

    if (typeof a === "string" && typeof b === "string") {
        return a < b ? -1 : a > b ? 1 : 0;
    }

    return Number(a) - Number(b);
}

/** The removed days a query can use: whole in its range, and past its checkpoint filter. */
function daysToRead(
    db: Database,
    query: MetricQuery,
    context: { removed: readonly string[]; marks: readonly CheckpointMark[]; notes: string[] }
): TotalsDay[] {
    const checkpointWheres = (query.where ?? []).filter((where) => where.dim === CHECKPOINT_GROUP);
    const partial: string[] = [];
    const cut: string[] = [];
    const days: TotalsDay[] = [];

    for (const day of context.removed) {
        const from = dayStart(day);
        const to = from + DAY_MS;

        if ((query.since !== undefined && from < query.since) || (query.until !== undefined && to > query.until)) {
            partial.push(day);
            continue;
        }

        const isCut = context.marks.some((mark) => mark.at > from && mark.at < to);
        const label = isCut ? NOT_KEPT : checkpointAt(context.marks, from);

        if (checkpointWheres.length > 0 && isCut) {
            cut.push(day);
            continue;
        }

        const passes = checkpointWheres.every((where) => {
            const built = buildLabelWhereSql(where, label);
            return db.query<{ ok: number | null }, typeof built.params>(built.sql).get(...built.params)?.ok === 1;
        });

        if (passes) {
            days.push({ day, label });
        }
    }

    if (partial.length > 0) {
        context.notes.push(
            `removed day(s) ${daysText(partial)} lie only partly in the range and are left out (a total is a whole UTC day)`
        );
    }

    if (cut.length > 0) {
        context.notes.push(`a checkpoint cuts removed day(s) ${daysText(cut)}: the checkpoint filter leaves them out`);
    }

    return days;
}

export interface TotalsQueryContext {
    metricId: number;
    /** Removed days that touch the range, from `removedDaysIn`. */
    removed: readonly string[];
    marks: readonly CheckpointMark[];
    groups: readonly string[];
    aggregates: readonly MetricAggregate[];
    /** The metric's declared (indexed) dims. */
    declared: readonly string[];
    /** The context numbers asked for, and the names the metric's rule keeps in a daily total. */
    fields: readonly ContextField[];
    kept: readonly string[];
}

export function queryWithTotals(
    db: Database,
    query: MetricQuery,
    context: TotalsQueryContext
): { rows: MetricQueryRow[]; notes: string[] } {
    const { metricId, groups, aggregates, marks } = context;
    const notes = [`${context.removed.length} removed day(s) (${daysText(context.removed)}) answer from daily totals`];
    const days = daysToRead(db, query, { removed: context.removed, marks, notes });
    const percentiles = aggregates.filter((aggregate) => percentileOf(aggregate) !== undefined);
    const merged = new Map<string, Group>();

    const read = (built: BuiltSql): void => {
        for (const row of db.query<Record<string, unknown>, typeof built.params>(built.sql).all(...built.params)) {
            const values = groups.map((_, index) => groupValueOf(row[`g${index}`]));
            const key = keyOf(values);
            let group = merged.get(key);

            if (!group) {
                group = { values, count: 0, sum: 0, min: null, max: null, histogram: {} };
                merged.set(key, group);
            }

            if (row.bucket !== undefined) {
                addHistogram(group.histogram, { [String(row.bucket)]: Number(row.count) });
            }

            // A totals histogram row carries no sum: its values come from the totals' own query.
            if (row.sum === undefined) {
                continue;
            }

            group.count += Number(row.count);
            group.sum += Number(row.sum);
            const min = Number(row.min);
            const max = Number(row.max);
            group.min = group.min === null ? min : Math.min(group.min, min);
            group.max = group.max === null ? max : Math.max(group.max, max);
        }
    };

    const kinds: PartKind[] = percentiles.length > 0 ? ["values", "buckets"] : ["values"];
    const rawKind: PartKind = percentiles.length > 0 ? "buckets" : "values";
    read(buildRawPartSql(metricId, query, { groups, marks, kind: rawKind, declared: context.declared }));

    for (const kind of days.length > 0 ? kinds : []) {
        read(buildTotalsPartSql(metricId, query, { groups, days, kind }));
    }

    for (const where of query.where ?? []) {
        if (days.length === 0 || where.dim === CHECKPOINT_GROUP) {
            continue;
        }

        const built = buildUnkeptDaysSql(metricId, where.dim, days);
        const unkept = db.query<{ days: number }, typeof built.params>(built.sql).get(...built.params)?.days ?? 0;

        if (unkept > 0) {
            notes.push(
                `${unkept} removed day(s) have totals that do not keep dim ${where.dim}: where leaves those out`
            );
        }
    }

    if (percentiles.length > 0) {
        notes.push(
            "percentiles are approximate here (log buckets, at most 4.5% off; across zero, at most 4.5% of the larger neighbour)"
        );
    }

    // A plain query without groups answers one row also for no events.
    if (groups.length === 0 && merged.size === 0) {
        merged.set("", { values: [], count: 0, sum: 0, min: null, max: null, histogram: {} });
    }

    const aggregateValue = (group: Group, aggregate: MetricAggregate): number | null => {
        if (aggregate === "count") {
            return group.count;
        }

        if (group.count === 0) {
            return null;
        }

        switch (aggregate) {
            case "sum":
                return group.sum;
            case "avg":
                return group.sum / group.count;
            case "min":
                return group.min;
            case "max":
                return group.max;
            default: {
                const estimate = histogramPercentile(group.histogram, percentileOf(aggregate) ?? 50);
                return estimate === null
                    ? null
                    : Math.min(group.max ?? estimate, Math.max(group.min ?? estimate, estimate));
            }
        }
    };
    const rows: MetricQueryRow[] = [...merged.values()].map((group) => ({
        group: Object.fromEntries(groups.map((name, index) => [name, group.values[index] ?? null])),
        values: Object.fromEntries(aggregates.map((aggregate) => [aggregate, aggregateValue(group, aggregate)])),
    }));
    if (context.fields.length > 0) {
        addContext(db, rows, { ...context, query, days });

        for (const { name } of days.length > 0 ? context.fields : []) {
            const built = buildContextDaysSql(metricId, name, days);
            const held = db.query<{ days: number }, typeof built.params>(built.sql).get(...built.params)?.days ?? 0;

            if (!context.kept.includes(name) || held === 0) {
                notes.push(`daily totals do not hold context ${name}: of those removed days nothing counts for it`);
            }
        }
    }

    return { rows: sortRows(rows, query, { groups, aggregates }), notes };
}

/**
 * Puts each group's context numbers on its row: from the single events, and from the daily totals of `days`. A group
 * without a number reads null.
 */
export function addContext(
    db: Database,
    rows: readonly MetricQueryRow[],
    context: {
        metricId: number;
        query: MetricQuery;
        groups: readonly string[];
        marks: readonly CheckpointMark[];
        declared: readonly string[];
        fields: readonly ContextField[];
        days: readonly TotalsDay[];
    }
): void {
    const { metricId, query, groups, fields, days } = context;
    const found = new Map<string, Array<number | null>>();
    const read = (built: BuiltSql): void => {
        for (const row of db.query<Record<string, unknown>, typeof built.params>(built.sql).all(...built.params)) {
            const key = keyOf(groups.map((_, index) => groupValueOf(row[`g${index}`])));
            const held = found.get(key) ?? fields.map(() => null);

            for (const [index, field] of fields.entries()) {
                const value = row[`c${index}`];
                const sofar = held[index] ?? null;

                if (typeof value !== "number") {
                    continue;
                }

                held[index] = sofar === null ? value : field.how === "max" ? Math.max(sofar, value) : sofar + value;
            }

            found.set(key, held);
        }
    };

    read(buildContextSql(metricId, query, context));

    if (days.length > 0) {
        read(buildTotalsContextSql(metricId, query, { groups, days, fields }));
    }

    for (const row of rows) {
        const held = found.get(keyOf(groups.map((name) => row.group[name] ?? null)));
        row.context = Object.fromEntries(fields.map((field, index) => [field.name, held?.[index] ?? null]));
    }
}

/** Sorts and limits merged rows by the same rules as the SQL of a plain query; `context.<name>` sorts like an aggregate. */
export function sortRows(
    rows: MetricQueryRow[],
    query: MetricQuery,
    shape: { groups: readonly string[]; aggregates: readonly MetricAggregate[] }
): MetricQueryRow[] {
    const { groups, aggregates } = shape;
    const by = query.sort?.by ?? (aggregates.includes("sum") ? "sum" : (aggregates[0] ?? "count"));
    const descending = query.sort?.descending ?? true;
    // As the SQL of a plain query: an aggregate's name wins over a dim of the same name.
    const sortValue = (row: MetricQueryRow): DimValue | undefined => {
        if (aggregates.some((aggregate) => aggregate === by)) {
            return row.values[by as MetricAggregate];
        }

        if (groups.includes(by)) {
            return row.group[by];
        }

        return by.startsWith(CONTEXT_SORT)
            ? row.context?.[by.slice(CONTEXT_SORT.length)]
            : row.values[by as MetricAggregate];
    };
    rows.sort((a, b) => compare(sortValue(a), sortValue(b)) * (descending ? -1 : 1));
    return rows.slice(0, queryLimitOf(query.limit));
}

/** The prefix of a sort key that names a context number. */
export const CONTEXT_SORT = "context.";
