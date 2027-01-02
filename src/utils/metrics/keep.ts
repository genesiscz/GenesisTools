import type { Database } from "bun:sqlite";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { checkKeep } from "./dims";
import { addHistogram, type Histogram } from "./histogram";
import { buildDayTotalsSql } from "./sql";
import type { MetricKeep, MetricKeepDay, MetricKeepInForce, MetricKeepUser } from "./types";

/**
 * The keep pass of one metric with a rule: which UTC days it totals, removes or completes, and each day's one
 * transaction. A day's events go only after its totals are written and agree with them in count and sum.
 */
const { log } = logger.scoped("metrics-keep");

export const DAY_MS = 86_400_000;
/** The largest difference between the events' sum and the totals' sum, relative to the sum. */
const SUM_TOLERANCE = 1e-9;

/** The UTC day name (YYYY-MM-DD) of a day number since the epoch. */
export function dayName(day: number): string {
    return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** The epoch ms at which a UTC day name starts. */
export function dayStart(name: string): number {
    return Date.parse(`${name}T00:00:00Z`);
}

export function producerKeepOf(text: string | null): MetricKeep | undefined {
    if (text === null) {
        return undefined;
    }

    const checked = checkKeep(SafeJSON.parse(text, { strict: true }));
    return checked.ok ? checked.keep : undefined;
}

export function userKeepOf(text: string | null): MetricKeepUser | undefined {
    if (text === null) {
        return undefined;
    }

    const parsed: unknown = SafeJSON.parse(text, { strict: true });
    const days = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "days") : undefined;
    return days === null || typeof days === "number" ? { days } : undefined;
}

/**
 * The rule that applies: the producer's, with the owner's number of days over it when set. Undefined when every event
 * stays (no producer rule, or the owner chose "for ever").
 */
export function keepInForce(producerText: string | null, userText: string | null): MetricKeepInForce | undefined {
    const producer = producerKeepOf(producerText);

    if (!producer) {
        return undefined;
    }

    const user = userKeepOf(userText);

    if (!user) {
        return { ...producer, by: "producer" };
    }

    return user.days === null ? undefined : { ...producer, days: user.days, by: "user" };
}

interface DayCount {
    count: number;
    sum: number;
    /** The context numbers a total adds up, by name: read apart from the totals, so a wrong total is seen. */
    context?: Record<string, number>;
}

interface DayState {
    events: number;
    sum: number;
    removed_at: number | null;
}

function countsOfDay(db: Database, metricId: number, day: number): DayCount {
    const row = db
        .query<{ count: number; sum: number | null }, [number, number, number]>(
            "SELECT COUNT(*) AS count, SUM(value) AS sum FROM events WHERE metric_id = ? AND at >= ? AND at < ?"
        )
        .get(metricId, day * DAY_MS, (day + 1) * DAY_MS);
    return { count: row?.count ?? 0, sum: row?.sum ?? 0 };
}

/** The names of the context numbers a rule adds up. `max` has no sum to compare. */
function addedNames(keep: MetricKeep): string[] {
    return Object.entries(keep.context ?? {}).flatMap(([name, how]) => (how === "sum" ? [name] : []));
}

/** What the day's single events add up to, with the context numbers of the rule. */
function eventsOfDay(db: Database, metricId: number, day: number, keep: MetricKeep): DayCount {
    const context = Object.fromEntries(
        addedNames(keep).map((name) => {
            const row = db
                .query<{ total: number | null }, [string, string, number, number, number]>(
                    `SELECT SUM(CASE WHEN json_type(context, ?) IN ('integer', 'real') THEN json_extract(context, ?) END) AS total
                     FROM events WHERE metric_id = ? AND at >= ? AND at < ?`
                )
                .get(contextPath(name), contextPath(name), metricId, day * DAY_MS, (day + 1) * DAY_MS);
            return [name, row?.total ?? 0];
        })
    );
    return { ...countsOfDay(db, metricId, day), context };
}

function contextPath(name: string): string {
    return `$."${name}"`;
}

/** The UTC days that hold single events, found by one index seek per day. */
function daysWithEvents(db: Database, metricId: number): number[] {
    const next = db.query<{ at: number | null }, [number, number]>(
        "SELECT MIN(at) AS at FROM events WHERE metric_id = ? AND at >= ?"
    );
    const days: number[] = [];
    let from = Number.MIN_SAFE_INTEGER;

    for (;;) {
        const at = next.get(metricId, from)?.at;

        if (at === null || at === undefined) {
            return days;
        }

        const day = Math.floor(at / DAY_MS);
        days.push(day);
        from = (day + 1) * DAY_MS;
    }
}

function stateOf(db: Database, metricId: number, day: string): DayState | null {
    return db
        .query<DayState, [number, string]>(
            "SELECT events, sum, removed_at FROM daily_state WHERE metric_id = ? AND day = ?"
        )
        .get(metricId, day);
}

function sumsAgree(totals: number, events: number): boolean {
    return Math.abs(totals - events) <= SUM_TOLERANCE * Math.max(1, Math.abs(events));
}

/** The first day the rule no longer keeps: days before it are removed. `before` can only move it later. */
function firstKeptDay(keep: MetricKeep, now: number, before: number | undefined): number {
    const today = Math.floor(now / DAY_MS);
    const ruled = today - keep.days + 1;
    return before === undefined ? ruled : Math.min(today, Math.max(ruled, Math.floor(before / DAY_MS)));
}

/**
 * What the pass would do to one metric, reading only. A closed day is totalled when its totals are missing or stale;
 * a day older than the rule is removed; events written late into a removed day are added to its totals.
 */
export function planKeep(
    db: Database,
    metricId: number,
    options: { keep: MetricKeep; now: number; before?: number }
): MetricKeepDay[] {
    const today = Math.floor(options.now / DAY_MS);
    const cutoff = firstKeptDay(options.keep, options.now, options.before);
    const plan: MetricKeepDay[] = [];

    for (const day of daysWithEvents(db, metricId)) {
        const name = dayName(day);
        const state = stateOf(db, metricId, name);
        const late = state !== null && state.removed_at !== null;

        if (!late && day >= today) {
            continue;
        }

        const counts = countsOfDay(db, metricId, day);

        if (late) {
            plan.push({ day: name, events: counts.count, action: "late" });
        } else if (day < cutoff) {
            plan.push({ day: name, events: counts.count, action: "remove" });
        } else if (!state || state.events !== counts.count || !sumsAgree(state.sum, counts.sum)) {
            plan.push({ day: name, events: counts.count, action: "total" });
        }
    }

    return plan;
}

interface DayTotal {
    count: number;
    sum: number;
    min: number;
    max: number;
    histogram: Histogram;
    context: Record<string, number>;
}

function addTotal(into: DayTotal, from: DayTotal, context: MetricKeep["context"]): void {
    into.count += from.count;
    into.sum += from.sum;
    into.min = Math.min(into.min, from.min);
    into.max = Math.max(into.max, from.max);
    addHistogram(into.histogram, from.histogram);

    for (const [name, value] of Object.entries(from.context)) {
        // A context may be named `toString`: only a number the total holds itself counts.
        const held = Object.hasOwn(into.context, name) ? into.context[name] : undefined;

        if (held === undefined) {
            into.context[name] = value;
        } else {
            into.context[name] = context?.[name] === "max" ? Math.max(held, value) : held + value;
        }
    }
}

/** The totals of the day's single events, by the text of its kept dims. */
function totalsOfEvents(db: Database, metricId: number, day: string, keep: MetricKeep): Map<string, DayTotal> {
    const from = dayStart(day);
    const built = buildDayTotalsSql(metricId, { from, to: from + DAY_MS }, keep);
    const names = Object.keys(keep.context ?? {});
    const totals = new Map<string, DayTotal>();

    for (const row of db.query<Record<string, unknown>, typeof built.params>(built.sql).iterate(...built.params)) {
        const dims = String(row.dims);
        const context: Record<string, number> = {};

        for (const [index, name] of names.entries()) {
            const value = row[`c${index}`];

            if (typeof value === "number") {
                context[name] = value;
            }
        }

        const part: DayTotal = {
            count: Number(row.count),
            sum: Number(row.sum),
            min: Number(row.min),
            max: Number(row.max),
            histogram: { [String(row.bucket)]: Number(row.count) },
            context,
        };
        const held = totals.get(dims);

        if (held) {
            addTotal(held, part, keep.context);
        } else {
            totals.set(dims, part);
        }
    }

    return totals;
}

interface TotalRow {
    dims: string;
    count: number;
    sum: number;
    min: number;
    max: number;
    histogram: string;
    context: string | null;
}

function storedTotals(db: Database, metricId: number, day: string): Map<string, DayTotal> {
    const rows = db
        .query<TotalRow, [number, string]>(
            "SELECT dims, count, sum, min, max, histogram, context FROM daily_totals WHERE metric_id = ? AND day = ?"
        )
        .all(metricId, day);
    return new Map(
        rows.map((row) => [
            row.dims,
            {
                count: row.count,
                sum: row.sum,
                min: row.min,
                max: row.max,
                histogram: SafeJSON.parse(row.histogram, { strict: true }) as Histogram,
                context:
                    row.context === null ? {} : (SafeJSON.parse(row.context, { strict: true }) as DayTotal["context"]),
            },
        ])
    );
}

function writeTotals(db: Database, metricId: number, day: string, totals: ReadonlyMap<string, DayTotal>): void {
    db.run("DELETE FROM daily_totals WHERE metric_id = ? AND day = ?", [metricId, day]);
    const insert = db.query(
        "INSERT INTO daily_totals (metric_id, day, dims, count, sum, min, max, histogram, context) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    );

    for (const [dims, total] of totals) {
        insert.run(
            metricId,
            day,
            dims,
            total.count,
            total.sum,
            total.min,
            total.max,
            SafeJSON.stringify(total.histogram, { strict: true }),
            Object.keys(total.context).length ? SafeJSON.stringify(total.context, { strict: true }) : null
        );
    }
}

function writtenCounts(db: Database, metricId: number, day: string, keep: MetricKeep): DayCount {
    const context = Object.fromEntries(
        addedNames(keep).map((name) => {
            const held = db
                .query<{ total: number | null }, [string, number, string]>(
                    "SELECT SUM(json_extract(context, ?)) AS total FROM daily_totals WHERE metric_id = ? AND day = ?"
                )
                .get(contextPath(name), metricId, day);
            return [name, held?.total ?? 0];
        })
    );
    const row = db
        .query<{ count: number | null; sum: number | null }, [number, string]>(
            "SELECT SUM(count) AS count, SUM(sum) AS sum FROM daily_totals WHERE metric_id = ? AND day = ?"
        )
        .get(metricId, day);
    return { count: row?.count ?? 0, sum: row?.sum ?? 0, context };
}

/** The totals do not add up to the events: the day's transaction rolls back and nothing is removed. */
export class KeepCheckError extends Error {}

function assertAgrees(written: DayCount, expected: DayCount): void {
    if (written.count !== expected.count || !sumsAgree(written.sum, expected.sum)) {
        throw new KeepCheckError(
            `the daily totals hold ${written.count} events with sum ${written.sum}, the events ${expected.count} with sum ${expected.sum}`
        );
    }

    for (const [name, total] of Object.entries(expected.context ?? {})) {
        const held = written.context?.[name] ?? 0;

        if (!sumsAgree(held, total)) {
            throw new KeepCheckError(`the daily totals hold ${held} for the context's ${name}, the events ${total}`);
        }
    }
}

export interface KeepDayOptions {
    metricId: number;
    keep: MetricKeep;
    plan: MetricKeepDay;
    now: number;
    /** A test's seam: runs inside the day's transaction, after the totals are written and before they are checked. */
    beforeCheck?: (context: { db: Database; metricId: number; day: string }) => void;
}

/**
 * One day of one metric in one transaction, so a crash leaves either the single events or the checked totals. Answers
 * how many events were deleted.
 */
export function applyKeepDay(db: Database, options: KeepDayOptions): number {
    const { metricId, keep, now } = options;
    const { day, action } = options.plan;
    const from = dayStart(day);

    return db.transaction((): number => {
        // The owner may have set a longer rule since the pass planned this day; single events do not come back.
        if (action !== "total") {
            const row = db
                .query<{ keep_json: string | null; keep_user: string | null }, [number]>(
                    "SELECT keep_json, keep_user FROM metrics WHERE id = ?"
                )
                .get(metricId);
            const current = row ? keepInForce(row.keep_json, row.keep_user) : undefined;

            if (!current || current.days > keep.days) {
                return 0;
            }
        }

        const events = eventsOfDay(db, metricId, from / DAY_MS, keep);

        if (events.count === 0) {
            return 0;
        }

        const totals = totalsOfEvents(db, metricId, day, keep);
        let expected = events;

        if (action === "late") {
            const before = writtenCounts(db, metricId, day, keep);
            expected = {
                count: before.count + events.count,
                sum: before.sum + events.sum,
                context: Object.fromEntries(
                    addedNames(keep).map((name) => [
                        name,
                        (before.context?.[name] ?? 0) + (events.context?.[name] ?? 0),
                    ])
                ),
            };

            for (const [dims, total] of storedTotals(db, metricId, day)) {
                const fresh = totals.get(dims);

                if (fresh) {
                    addTotal(total, fresh, keep.context);
                }

                totals.set(dims, total);
            }
        }

        writeTotals(db, metricId, day, totals);
        options.beforeCheck?.({ db, metricId, day });
        assertAgrees(writtenCounts(db, metricId, day, keep), expected);
        db.run(
            "INSERT INTO daily_state (metric_id, day, events, sum, totalled_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(metric_id, day) DO UPDATE SET events = excluded.events, sum = excluded.sum, totalled_at = excluded.totalled_at",
            [metricId, day, expected.count, expected.sum, now]
        );

        if (action === "total") {
            return 0;
        }

        const removed = db.run("DELETE FROM events WHERE metric_id = ? AND at >= ? AND at < ?", [
            metricId,
            from,
            from + DAY_MS,
        ]).changes;
        db.run("UPDATE daily_state SET removed_at = COALESCE(removed_at, ?) WHERE metric_id = ? AND day = ?", [
            now,
            metricId,
            day,
        ]);
        log.debug({ metricId, day, action, removed }, "a metrics day moved into its daily totals");
        return removed;
    })();
}
