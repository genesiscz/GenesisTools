import type { SQLQueryBindings } from "bun:sqlite";
import { getCursor } from "@app/bazar/lib/store/cursors";
import type { Sql } from "@app/bazar/lib/store/db";
import { fromJson } from "@app/bazar/lib/store/json";
import type { EventRow } from "@app/bazar/lib/store/schema";
import { getSourceState } from "@app/bazar/lib/store/source-state";
import type { EventKind } from "@app/bazar/lib/types";

type Params = SQLQueryBindings[];

export type WindowSpec =
    | { mode: "runs"; n: number }
    | { mode: "since"; cutoff: Date }
    | { mode: "sinceRun"; runId: number }
    | { mode: "cursor"; name: string };

export interface ResolvedWindow {
    spec: WindowSpec;
    /** Exclusive lower run bound for run-based windows; for a cursor, the run of the acknowledged event. */
    baselineRunId: number;
    /** The newest finished run when the window was resolved. Inclusive. */
    headRunId: number;
    /** How many finished runs are in (baseline, head]. A crashed or running run is never counted (G8). */
    runCount: number;
    /** Cursor windows: events after this id (G4). 0 for run-based windows. */
    afterEventId: number;
    from: string | null;
    to: string | null;
}

function single(sql: Sql, query: string, params: Params): number | null {
    const row = sql.query<{ id: number | null }, Params>(query).get(...params);
    return row?.id ?? null;
}

/** Every window becomes (baselineRunId, headRunId] over finished runs; a cursor adds an event-id floor. */
export function resolveWindow(sql: Sql, spec: WindowSpec): ResolvedWindow {
    const head = single(sql, "SELECT id FROM runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1", []) ?? 0;
    let baseline = 0;
    let afterEventId = 0;

    if (spec.mode === "runs") {
        baseline =
            single(sql, "SELECT id FROM runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1 OFFSET ?", [
                Math.max(1, spec.n),
            ]) ?? 0;
    } else if (spec.mode === "since") {
        baseline =
            single(sql, "SELECT MAX(id) AS id FROM runs WHERE finished_at IS NOT NULL AND finished_at <= ?", [
                spec.cutoff.toISOString(),
            ]) ?? 0;
    } else if (spec.mode === "sinceRun") {
        baseline = spec.runId;
    } else {
        afterEventId = getCursor(sql, spec.name)?.last_event_id ?? 0;
        baseline =
            afterEventId === 0 ? 0 : (single(sql, "SELECT run_id AS id FROM events WHERE id = ?", [afterEventId]) ?? 0);
    }

    baseline = Math.min(baseline, head);
    // Aggregated in SQL: the window's size never depends on how many runs the history holds.
    const range = sql
        .query<{ n: number; from_at: string | null }, Params>(
            `SELECT agg.n, f.started_at AS from_at
             FROM (SELECT COUNT(*) AS n, MIN(id) AS first FROM runs WHERE finished_at IS NOT NULL AND id > ? AND id <= ?) agg
             LEFT JOIN runs f ON f.id = agg.first`
        )
        .get(baseline, head);
    const from = range?.from_at ?? null;
    const to =
        head === 0
            ? null
            : (sql.query<{ finished_at: string | null }, Params>("SELECT finished_at FROM runs WHERE id = ?").get(head)
                  ?.finished_at ?? null);

    return { spec, baselineRunId: baseline, headRunId: head, runCount: range?.n ?? 0, afterEventId, from, to };
}

export interface WindowEvent extends EventRow {
    source: string;
    source_id: string;
    current_class: string | null;
    decided_by: string | null;
}

export interface WindowChanges {
    events: WindowEvent[];
    /** Rows the SQL returned: the proof that the bound sits in the query, not in a filter after it. */
    rowsRead: number;
    hasMore: boolean;
}

/** One query for all four modes, bounded in SQL by the finished-run set, the cursor floor and the limit. */
export function readChanges(
    sql: Sql,
    input: {
        window: ResolvedWindow;
        profile: string;
        kinds?: readonly EventKind[];
        classes?: readonly string[];
        limit: number;
    }
): WindowChanges {
    const w = input.window;
    const cursor = w.spec.mode === "cursor";
    const params: Params = [input.profile, cursor ? 0 : w.baselineRunId, w.headRunId, w.afterEventId, input.profile];
    const where: string[] = [];

    if (input.kinds && input.kinds.length > 0) {
        where.push(`e.kind IN (${input.kinds.map(() => "?").join(", ")})`);
        params.push(...input.kinds);
    }

    if (input.classes && input.classes.length > 0) {
        const marks = input.classes.map(() => "?").join(", ");
        where.push(`(e.class_at_event IN (${marks}) OR lc.class IN (${marks}))`);
        params.push(...input.classes, ...input.classes);
    }

    params.push(input.limit + 1);
    const rows = sql
        .query<WindowEvent, Params>(
            `SELECT e.*, l.source, l.source_id, lc.class AS current_class, lc.decided_by
             FROM events e
             JOIN listings l ON l.id = e.listing_id
             LEFT JOIN listing_class lc ON lc.listing_id = e.listing_id AND lc.profile = ?
             WHERE e.run_id IN (SELECT id FROM runs WHERE finished_at IS NOT NULL AND id > ? AND id <= ?)
               AND e.id > ? AND e.profile IN ('', ?)
               ${where.map((w) => `AND ${w}`).join(" ")}
             ORDER BY e.id LIMIT ?`
        )
        .all(...params);
    const hasMore = rows.length > input.limit;
    return { events: hasMore ? rows.slice(0, input.limit) : rows, rowsRead: rows.length, hasMore };
}

export type NetKind =
    | "came_and_went"
    | "created"
    | "removed"
    | "delisted"
    | "relisted"
    | "restocked"
    | "sold_out"
    | "price_changed"
    | "reserved"
    | "unreserved"
    | "repost_linked"
    | "reclassified"
    | "edited"
    | "bumped";

const NET_PRIORITY: readonly NetKind[] = [
    "relisted",
    "restocked",
    "sold_out",
    "price_changed",
    "reserved",
    "unreserved",
    "repost_linked",
    "reclassified",
    "edited",
    "bumped",
];

/** The events that move a listing between live and gone; the last one in the window decides its net state. */
const LIFECYCLE: readonly string[] = ["removed", "delisted", "relisted"];

/** Opposite availability moves: within a pair only the later event says where the listing ended up. */
const OPPOSING: ReadonlyArray<readonly [NetKind, NetKind]> = [
    ["restocked", "sold_out"],
    ["reserved", "unreserved"],
];

/** The kinds of a listing's events with each opposing pair reduced to its last event. */
function finalKinds(list: readonly WindowEvent[]): string[] {
    const kinds = list.map((e) => e.kind);
    const drop = new Set<string>();

    for (const pair of OPPOSING) {
        const last = list.findLast((e) => pair.some((kind) => kind === e.kind));

        for (const kind of pair) {
            if (last && kind !== last.kind) {
                drop.add(kind);
            }
        }
    }

    return kinds.filter((kind) => !drop.has(kind));
}

export interface NetChange {
    key: string;
    listingId: number;
    net: NetKind;
    kinds: string[];
    eventIds: number[];
    firstEventId: number;
    lastEventId: number;
    runId: number;
    at: string;
    classAtEvent: string | null;
    old?: unknown;
    new?: unknown;
    steps?: number;
    reason?: string;
    daysListed?: number;
    lastPrice?: unknown;
}

function asObj(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : {};
}

/**
 * One entry per listing: created then removed is came_and_went; three price changes are one entry with steps 3. A
 * listing that was removed and relisted inside the window is live at its end, so it is never reported as gone.
 */
export function netChanges(events: readonly WindowEvent[]): NetChange[] {
    const byListing = new Map<number, WindowEvent[]>();

    for (const event of events) {
        const list = byListing.get(event.listing_id) ?? [];
        list.push(event);
        byListing.set(event.listing_id, list);
    }

    const out: NetChange[] = [];

    for (const [listingId, list] of byListing) {
        const kinds = list.map((e) => e.kind);
        const last = list[list.length - 1];
        const base: NetChange = {
            key: `${last.source}:${last.source_id}`,
            listingId,
            net: "edited",
            kinds,
            eventIds: list.map((e) => e.id),
            firstEventId: list[0].id,
            lastEventId: last.id,
            runId: last.run_id,
            at: last.at,
            classAtEvent: last.class_at_event,
        };
        const created = list.find((e) => e.kind === "created");
        const lifecycle = list.filter((e) => LIFECYCLE.includes(e.kind));
        const lastTransition = lifecycle[lifecycle.length - 1];
        const gone = lastTransition && lastTransition.kind !== "relisted" ? lastTransition : undefined;

        if (created && gone) {
            out.push({ ...base, net: "came_and_went", lastPrice: asObj(fromJson(gone.old_json)).price });
            continue;
        }

        if (created) {
            out.push({ ...base, net: "created", new: asObj(fromJson(created.new_json)).price });
            continue;
        }

        if (gone) {
            const old = asObj(fromJson(gone.old_json));
            const firstSeen = typeof old.firstSeenAt === "string" ? Date.parse(old.firstSeenAt) : Number.NaN;
            const reason = asObj(fromJson(gone.new_json)).reason;
            out.push({
                ...base,
                net: gone.kind === "delisted" ? "delisted" : "removed",
                reason: typeof reason === "string" ? reason : undefined,
                lastPrice: old.price,
                daysListed: Number.isNaN(firstSeen)
                    ? undefined
                    : Math.max(0, Math.round((Date.parse(gone.at) - firstSeen) / 86_400_000)),
            });
            continue;
        }

        const remaining = finalKinds(list);
        const net = NET_PRIORITY.find((kind) => remaining.includes(kind)) ?? "edited";
        const ofKind = list.filter((e) => e.kind === net);
        const firstOfKind = ofKind[0];
        const lastOfKind = ofKind[ofKind.length - 1];
        out.push({
            ...base,
            net,
            old: firstOfKind ? fromJson(firstOfKind.old_json) : undefined,
            new: lastOfKind ? fromJson(lastOfKind.new_json) : undefined,
            steps: ofKind.length > 1 ? ofKind.length : undefined,
        });
    }

    return out.sort((a, b) => a.firstEventId - b.firstEventId);
}

export type RemovalsKnown = "yes" | "partly" | "no";

export interface SourceCoverage {
    reads: number;
    completeReads: number;
    lastStatus: string | null;
    lastCompleteRunId: number | null;
    removalsKnown: RemovalsKnown;
    missingUnconfirmed: number;
    cooldownUntil: string | null;
}

/**
 * Per source, from the reads of the window's runs (bounded in SQL by the same run range, aggregated in SQL). A cursor
 * window also covers the acknowledged run when the window still shows later events of that run.
 */
export function windowCoverage(
    sql: Sql,
    input: { window: ResolvedWindow; sources: readonly string[]; now: Date }
): Record<string, SourceCoverage> {
    const w = input.window;
    const floor = coverageFloor(sql, w);
    const finished = "run_id IN (SELECT id FROM runs WHERE finished_at IS NOT NULL)";
    const totals = sql
        .query<{ source: string; reads: number; complete_reads: number }, Params>(
            `SELECT source, COUNT(*) AS reads, SUM(complete) AS complete_reads FROM reads
             WHERE run_id > ? AND run_id <= ? AND ${finished} GROUP BY source`
        )
        .all(floor, w.headRunId);
    const newest = sql
        .query<{ source: string; status: string; complete: number }, Params>(
            `SELECT source, status, complete FROM (
                SELECT source, status, complete, run_id, query_id,
                    ROW_NUMBER() OVER (PARTITION BY query_id ORDER BY run_id DESC) AS rn
                FROM reads WHERE run_id > ? AND run_id <= ? AND ${finished})
             WHERE rn = 1 ORDER BY run_id, query_id`
        )
        .all(floor, w.headRunId);
    const lastComplete = new Map(
        sql
            .query<{ source: string; id: number }, Params>(
                `SELECT source, MAX(run_id) AS id FROM reads WHERE complete = 1 AND run_id <= ? AND ${finished}
                 GROUP BY source`
            )
            .all(w.headRunId)
            .map((r) => [r.source, r.id])
    );
    const missing = new Map(
        sql
            .query<{ source: string; n: number }, Params>(
                "SELECT source, COUNT(*) AS n FROM listings WHERE state = 'missing' GROUP BY source"
            )
            .all()
            .map((r) => [r.source, r.n])
    );
    const out: Record<string, SourceCoverage> = {};
    const names = new Set([...input.sources, ...totals.map((r) => r.source)]);

    for (const source of names) {
        const total = totals.find((r) => r.source === source);
        const newestOfSource = newest.filter((r) => r.source === source);
        const completeReads = total?.complete_reads ?? 0;
        const missingUnconfirmed = missing.get(source) ?? 0;
        const allNewestComplete = newestOfSource.length > 0 && newestOfSource.every((r) => r.complete === 1);
        const removalsKnown: RemovalsKnown =
            allNewestComplete && missingUnconfirmed === 0 ? "yes" : completeReads > 0 ? "partly" : "no";
        const state = getSourceState(sql, source);
        const cooldown = state?.cooldown_until ?? null;

        out[source] = {
            reads: total?.reads ?? 0,
            completeReads,
            lastStatus: newestOfSource.length > 0 ? newestOfSource[newestOfSource.length - 1].status : null,
            lastCompleteRunId: lastComplete.get(source) ?? null,
            removalsKnown,
            missingUnconfirmed,
            cooldownUntil: cooldown !== null && Date.parse(cooldown) > input.now.getTime() ? cooldown : null,
        };
    }

    return out;
}

/** Exclusive lower run bound of coverage: a cursor window that shows later events of its acknowledged run includes it. */
function coverageFloor(sql: Sql, w: ResolvedWindow): number {
    if (w.spec.mode !== "cursor" || w.baselineRunId === 0) {
        return w.baselineRunId;
    }

    const pending = sql
        .query<{ id: number }, Params>("SELECT id FROM events WHERE run_id = ? AND id > ? LIMIT 1")
        .get(w.baselineRunId, w.afterEventId);
    return pending ? w.baselineRunId - 1 : w.baselineRunId;
}
