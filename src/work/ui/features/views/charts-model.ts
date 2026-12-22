/**
 * Flow from the journal (M3-28): per week how many items were made, spotted, finished and dropped, and how long the
 * finished ones took. Cycle time runs from the first claim to the finish; lead time from the creation to the finish.
 * Both count only the items whose claim or creation the read window holds, so a long one started earlier is left
 * out of that number and the page says so.
 */
import { daysBetween, weekOf } from "./days";

/** The week counts the charts page offers. It lives here so the route reads it without loading the charts (W3-49). */
export const CHART_WEEKS = [4, 8, 12, 26] as const;

/** The most week labels an axis prints; more weeks than that take an even step between labels. */
export const AXIS_LABELS = 8;

/** Every how many weeks an axis prints its label (W-17): one step for every chart, so equal weeks look equal. */
export function axisStep(weeks: number, most: number = AXIS_LABELS): number {
    return Math.max(1, Math.ceil(weeks / most));
}

/** The fields of a `changes` row the charts read. */
export interface JournalRow {
    seq: number;
    ts: string;
    item: string;
    kind: string;
    data?: unknown;
}

export interface FlowWeek {
    week: string;
    created: number;
    spotted: number;
    finished: number;
    dropped: number;
    /** Median days from the claim to the finish of the items finished that week; absent with none. */
    cycle?: number;
    lead?: number;
}

export interface FlowSummary {
    created: number;
    finished: number;
    dropped: number;
    cycleMedian?: number;
    cycleP85?: number;
    leadMedian?: number;
    /** Finished items with a claim in the window, and all finished ones. */
    cycleCounted: number;
}

export const FLOW_KINDS = ["created", "moved", "claimed"] as const;

function record(value: unknown): Record<string, unknown> {
    return typeof value === "object" && value !== null ? { ...value } : {};
}

function text(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

/** The value under which p of the sorted values lie (nearest rank). */
export function percentile(values: readonly number[], p: number): number | undefined {
    if (values.length === 0) {
        return undefined;
    }

    const sorted = [...values].sort((a, b) => a - b);
    const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
    return sorted[rank];
}

const DAY_OF = (ts: string) => ts.slice(0, 10);

/** Days between two moments, to a tenth. */
function daysApart(from: string, to: string): number {
    const ms = Date.parse(to) - Date.parse(from);
    return Number.isFinite(ms) ? Math.round((ms / 86_400_000) * 10) / 10 : daysBetween(DAY_OF(from), DAY_OF(to));
}

function append(buckets: Map<string, number[]>, key: string, value: number): void {
    const bucket = buckets.get(key);

    if (bucket === undefined) {
        buckets.set(key, [value]);
    } else {
        bucket.push(value);
    }
}

interface Finish {
    item: string;
    ts: string;
}

/**
 * A finish is the first arrival at fixed or done: an owner's confirm of a fixed item is not a second finish, and an
 * item that is reopened and finished again keeps its first one.
 * A claim is a `claimed` change or a move to active.
 */
export function flowWeeks(
    rows: readonly JournalRow[],
    weeks: readonly string[]
): { weeks: FlowWeek[]; summary: FlowSummary } {
    const ordered = [...rows].sort((a, b) => a.seq - b.seq);
    const created = new Map<string, string>();
    const claimed = new Map<string, string>();
    const finishes: Finish[] = [];
    const finishedItems = new Set<string>();
    const out = new Map<string, FlowWeek>(
        weeks.map((week) => [week, { week, created: 0, spotted: 0, finished: 0, dropped: 0 }])
    );
    const bucket = (ts: string) => out.get(weekOf(DAY_OF(ts)));
    let dropped = 0;
    let made = 0;

    for (const row of ordered) {
        const data = record(row.data);

        if (row.kind === "created") {
            created.set(row.item, row.ts);
            const week = bucket(row.ts);

            if (week !== undefined) {
                week.created += 1;
                made += 1;
                week.spotted += data.state === "spotted" ? 1 : 0;
            }

            continue;
        }

        const to = row.kind === "claimed" ? "active" : text(data.to);
        const from = text(data.from);

        if (to === "active" && !claimed.has(row.item)) {
            claimed.set(row.item, row.ts);
        }

        if ((to === "fixed" || to === "done") && from !== "fixed" && !finishedItems.has(row.item)) {
            finishedItems.add(row.item);
            finishes.push({ item: row.item, ts: row.ts });
        }

        if (to === "dropped") {
            const week = bucket(row.ts);

            if (week !== undefined) {
                week.dropped += 1;
                dropped += 1;
            }
        }
    }

    const cycles = new Map<string, number[]>();
    const leads = new Map<string, number[]>();
    const allCycles: number[] = [];
    const allLeads: number[] = [];
    let finished = 0;

    for (const finish of finishes) {
        const week = bucket(finish.ts);

        if (week === undefined) {
            continue;
        }

        week.finished += 1;
        finished += 1;
        const claim = claimed.get(finish.item);
        const made = created.get(finish.item);

        if (claim !== undefined && claim <= finish.ts) {
            const days = daysApart(claim, finish.ts);
            append(cycles, week.week, days);
            allCycles.push(days);
        }

        if (made !== undefined) {
            const days = daysApart(made, finish.ts);
            append(leads, week.week, days);
            allLeads.push(days);
        }
    }

    for (const week of out.values()) {
        week.cycle = percentile(cycles.get(week.week) ?? [], 0.5);
        week.lead = percentile(leads.get(week.week) ?? [], 0.5);
    }

    return {
        weeks: [...out.values()],
        summary: {
            created: made,
            finished,
            dropped,
            cycleMedian: percentile(allCycles, 0.5),
            cycleP85: percentile(allCycles, 0.85),
            leadMedian: percentile(allLeads, 0.5),
            cycleCounted: allCycles.length,
        },
    };
}

/** "2.5 d", "—" for none. */
export function daysLabel(days: number | undefined): string {
    return days === undefined ? "none" : `${days % 1 === 0 ? days.toFixed(0) : days.toFixed(1)} d`;
}
