import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "@genesiscz/utils/database/migrations";
import { SafeJSON } from "@genesiscz/utils/json";
import { MetricsInputError } from "./dims";
import { METRICS_MIGRATION_SCOPE, METRICS_MIGRATIONS } from "./migrations";
import { drainSpool } from "./spool";
import { MetricsStore } from "./store";
import type { MetricQuery, MetricQueryResult, StoredEvent } from "./types";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const TODAY = Math.floor(NOW / DAY) * DAY;
const KEEP = { days: 2, dims: ["kind"], context: { count: "sum", max: "max" } } as const;
const stores: MetricsStore[] = [];

afterEach(() => {
    for (const store of stores.splice(0)) {
        store.close();
    }
});

/** A fixed stream of pseudo-random numbers in [0, 1), so a failure repeats. */
function random(seed: number): () => number {
    let state = seed;
    return () => {
        state = (state * 48_271) % 2_147_483_647;
        return state / 2_147_483_647;
    };
}

/** 600 events over five days, today included, plus a metric without a rule. */
function events(): StoredEvent[] {
    const next = random(7);
    return Array.from({ length: 600 }, (_, index): StoredEvent => {
        const day = index % 5;
        return {
            project: "shop",
            metric: index % 10 === 9 ? "plain.ms" : "burst.ms",
            at: TODAY - day * DAY + Math.floor(next() * 11 * 3_600_000),
            value: Math.round(next() * 1_000 * 100) / 100,
            dims: { kind: ["a", "b", "c"][index % 3] ?? "a", user: `u${index % 4}`, flag: index % 2 === 0 },
            context: { count: 1 + (index % 3), max: index % 17 },
        };
    });
}

function seeded(withRule = true): MetricsStore {
    const store = MetricsStore.open({ path: ":memory:" });
    stores.push(store);

    if (withRule) {
        store.define({ project: "shop", metric: "burst.ms", keep: { ...KEEP, dims: [...KEEP.dims] } });
    }

    store.insert(events());
    return store;
}

function run(store: MetricsStore, extra: Partial<MetricQuery> = {}): MetricQueryResult {
    return store.query({
        project: "shop",
        metric: "burst.ms",
        aggregates: ["count", "sum", "avg", "min", "max"],
        ...extra,
    });
}

/** Rows by group, with values rounded to what two summation orders may differ by. */
function rowsOf(result: MetricQueryResult): string[] {
    return result.rows
        .map((row) =>
            SafeJSON.stringify({
                group: row.group,
                values: Object.fromEntries(
                    Object.entries(row.values).map(([name, value]) => [
                        name,
                        value === null ? null : Number(value.toFixed(6)),
                    ])
                ),
            })
        )
        .sort();
}

const count = (store: MetricsStore, metric = "burst.ms"): number =>
    store.events({ project: "shop", metric, limit: 10_000 }).rows.length;

describe("metrics keep pass", () => {
    test("a query over removed and present days equals the same query on an untouched store", async () => {
        const store = seeded();
        const untouched = seeded();
        const result = await store.prune({ now: NOW });

        expect(result.failed).toEqual([]);
        expect(result.moved).toBe(300);
        expect(count(store)).toBeLessThan(count(untouched));

        for (const extra of [
            {},
            { groupBy: ["kind"] },
            { groupBy: ["kind", "time:day"], sort: { by: "sum", descending: false }, limit: 7 },
            { since: TODAY - 3 * DAY, until: TODAY, where: [{ dim: "kind", op: "=", value: "b" } as const] },
        ]) {
            expect(rowsOf(run(store, extra))).toEqual(rowsOf(run(untouched, extra)));
        }

        const estimate = run(store, {
            aggregates: ["p50", "p90"],
            groupBy: ["kind"],
            sort: { by: "kind", descending: false },
        });
        const exact = run(untouched, {
            aggregates: ["p50", "p90"],
            groupBy: ["kind"],
            sort: { by: "kind", descending: false },
        });
        const kindsOf = (rows: typeof exact.rows) => rows.map((row) => row.group.kind);
        expect(kindsOf(exact.rows).length).toBeGreaterThan(1);
        expect(kindsOf(estimate.rows)).toEqual(kindsOf(exact.rows));
        estimate.rows.forEach((row, index) => {
            for (const name of ["p50", "p90"] as const) {
                const real = exact.rows[index]?.values[name] ?? 0;
                expect(Math.abs((row.values[name] ?? 0) - real) / real).toBeLessThan(0.05);
            }
        });
        expect(estimate.notes?.join(" ")).toContain("approximate");
        expect(store.catalog().find((entry) => entry.metric === "burst.ms")?.totals).toMatchObject({
            days: 3,
            events: result.moved,
        });
    });

    test("context numbers over removed and present days equal an untouched store's, and sort the rows", async () => {
        const store = seeded();
        const untouched = seeded();
        const context = ["count", "max"];
        const by = (extra: Partial<MetricQuery>) => ({ groupBy: ["kind"], context, ...extra });
        const sorted = by({ sort: { by: "context.count", descending: true }, limit: 2 });
        const plain = run(untouched, sorted);
        await store.prune({ now: NOW });
        const pick = (result: MetricQueryResult) => result.rows.map((row) => [row.group.kind, row.context]);

        expect(pick(run(store, sorted))).toEqual(pick(plain));
        expect(plain.rows).toHaveLength(2);
        expect(plain.rows[0]?.context?.count).toBeGreaterThanOrEqual(plain.rows[1]?.context?.count ?? 0);
        expect(plain.contextMax).toEqual(["max"]);
        const all = run(untouched, { context }).rows[0]?.context;
        const brute = events().filter((each) => each.metric === "burst.ms");
        expect(all).toEqual({
            count: brute.reduce((sum, each) => sum + (each.context as { count: number }).count, 0),
            max: Math.max(...brute.map((each) => (each.context as { max: number }).max)),
        });
        expect(run(store, { context }).rows[0]?.context).toEqual(all);
        expect(run(store, { context }).notes?.join(" ")).not.toContain("do not hold");

        const missing = run(store, { context: ["draws"] });
        expect(missing.rows[0]?.context).toEqual({ draws: null });
        expect(missing.notes?.join(" ")).toContain("do not hold context draws");
        expect(() => run(store, { context: ["a'b"] })).toThrow(MetricsInputError);

        const ruleless = seeded(false);
        expect(run(ruleless, { context: ["count"] }).rows[0]?.context?.count).toBe(all?.count);
    });

    test("groups of removed days stay apart when a dim value holds a separator", async () => {
        const store = seeded(false);
        store.define({ project: "shop", metric: "nul.ms", keep: { days: 2, dims: ["a", "b"], context: {} } });
        const pairs = [
            ["x\u0000string:y", "z"],
            ["x", "y\u0000string:z"],
        ];
        store.insert(
            pairs.map(
                ([a = "", b = ""]): StoredEvent => ({
                    project: "shop",
                    metric: "nul.ms",
                    at: TODAY - 4 * DAY,
                    value: 1,
                    dims: { a, b },
                })
            )
        );
        await store.prune({ now: NOW });

        expect(run(store, { metric: "nul.ms", groupBy: ["a", "b"] }).rows).toHaveLength(2);
    });

    test("a metric that gains a rule during a prune keeps its older events", async () => {
        const store = seeded();
        const plain = () => store.events({ project: "shop", metric: "plain.ms", limit: 1_000 }).rows.length;
        const before = plain();
        // Runs in the turn the prune leaves between two days.
        setTimeout(() => store.define({ project: "shop", metric: "plain.ms", keep: { ...KEEP, dims: ["kind"] } }), 0);
        await store.prune({ now: NOW, before: NOW + DAY });

        expect(before).toBeGreaterThan(0);
        expect(plain()).toBe(before);
    });

    test("a dim the totals do not keep reads (not kept), a where on it and a partial day say so", async () => {
        const store = seeded();
        const all = run(store).rows[0]?.values.count ?? 0;
        await store.prune({ now: NOW });

        const byUser = run(store, { groupBy: ["user"] });
        const notKept = byUser.rows.find((row) => row.group.user === "(not kept)");
        expect(byUser.rows.reduce((sum, row) => sum + (row.values.count ?? 0), 0)).toBe(all);
        expect(notKept?.values.count).toBe(all - count(store));

        const hours = run(store, { groupBy: ["time:hour"], limit: 200 });
        expect(hours.rows.find((row) => row.group["time:hour"] === "(not kept)")?.values.count).toBe(
            all - count(store)
        );

        const filtered = run(store, { where: [{ dim: "user", op: "=", value: "u1" }] });
        expect(filtered.notes?.join(" ")).toContain("do not keep dim user");

        const partial = run(store, { since: TODAY - 4 * DAY + 3_600_000 });
        expect(partial.notes?.join(" ")).toContain("partly in the range");
        expect(store.events({ project: "shop", metric: "burst.ms" }).notes?.join(" ")).toContain("are removed");
    });

    test("a checkpoint inside a removed day is (not kept); the others answer by their label", async () => {
        const store = seeded();
        store.addCheckpoint({ project: "shop", name: "v1", at: TODAY - 3 * DAY + 3_600_000 });
        await store.prune({ now: NOW });
        const labels = run(store, { groupBy: ["checkpoint"] }).rows.map((row) => row.group.checkpoint);
        expect(labels.sort()).toEqual(["(before v1)", "(not kept)", "v1"]);
        const since = run(store, { where: [{ dim: "checkpoint", op: "=", value: "v1" }] });
        expect(since.notes?.join(" ")).toContain("cuts");
        expect(since.rows[0]?.values.count).toBeGreaterThan(0);
    });

    test("a crash between the totals and the delete, or totals that disagree, leave the events", async () => {
        for (const beforeCheck of [
            () => {
                throw new Error("killed");
            },
            ({ db, metricId }: { db: Database; metricId: number }) => {
                db.run("UPDATE daily_totals SET count = count + 1 WHERE metric_id = ?", [metricId]);
            },
        ]) {
            const store = seeded();
            const before = count(store);
            const result = await store.prune({ now: NOW, beforeCheck });
            expect(result.failed).toHaveLength(1);
            expect(result.moved).toBe(0);
            expect(count(store)).toBe(before);
            expect(run(store).notes).toBeUndefined();
        }
    });

    test("an event of 0 that joins a totalled day is counted, and an older --before keeps no more than the rule", async () => {
        const store = seeded();
        await store.prune({ now: NOW });
        const yesterday = TODAY - DAY;
        const before = count(store);
        store.insert([
            { project: "shop", metric: "burst.ms", at: yesterday + 5_000, value: 0, dims: { kind: "a" }, context: {} },
        ]);
        const again = await store.prune({ now: NOW });
        expect(again.metrics.flatMap((metric) => metric.days)).toEqual([
            { day: new Date(yesterday).toISOString().slice(0, 10), events: expect.any(Number), action: "total" },
        ]);
        expect(count(store)).toBe(before + 1);

        const ruled = await seeded().prune({ now: NOW });
        const older = await seeded().prune({ now: NOW, before: TODAY - 30 * DAY });
        expect(older.moved).toBe(ruled.moved);
    });

    test("a late event joins its removed day and a second pass changes nothing", async () => {
        const store = seeded();
        const all = run(store).rows[0]?.values ?? {};
        await store.prune({ now: NOW });
        const again = await store.prune({ now: NOW });
        expect(again.metrics).toEqual([]);

        store.insert([
            {
                project: "shop",
                metric: "burst.ms",
                at: TODAY - 4 * DAY + 5_000,
                value: 5_000,
                dims: { kind: "a" },
                context: { count: 2, max: 99 },
            },
        ]);
        expect(run(store).rows[0]?.values.count).toBe((all.count ?? 0) + 1);
        const late = await store.prune({ now: NOW });
        expect(late.metrics[0]?.days).toEqual([
            { day: new Date(TODAY - 4 * DAY).toISOString().slice(0, 10), events: 1, action: "late" },
        ]);
        const after = run(store).rows[0]?.values ?? {};
        expect(after.count).toBe((all.count ?? 0) + 1);
        expect(after.max).toBe(5_000);
        expect(after.sum).toBeCloseTo((all.sum ?? 0) + 5_000, 6);
    });

    test("late events of several kinds merge into their day's totals: every number equals an untouched copy", async () => {
        const store = seeded();
        const copy = seeded();
        await store.prune({ now: NOW });
        // Smaller and larger than any seeded value, a kind the day has not seen, and one event with no context.
        const late = (["a", "b", "new"] as const).flatMap((kind, index): StoredEvent[] => [
            {
                project: "shop",
                metric: "burst.ms",
                at: TODAY - 3 * DAY + index,
                value: index - 7,
                dims: { kind },
                context: { count: 5 + index, max: 40 + index },
            },
            { project: "shop", metric: "burst.ms", at: TODAY - 3 * DAY + 9, value: 4_000 + index, dims: { kind } },
        ]);
        store.insert(late);
        copy.insert(late);
        const pass = await store.prune({ now: NOW });
        expect(pass.failed).toEqual([]);
        expect(pass.moved).toBe(late.length);

        const ask = { groupBy: ["kind", "time:day"], context: ["count", "max"], limit: 1_000 };
        const byGroup = (result: MetricQueryResult) =>
            result.rows.map((row) => SafeJSON.stringify([row.group, row.context])).sort();
        // The copy has no rule in force for its maximum, so both ask the store that knows the rule.
        expect(rowsOf(run(store, ask))).toEqual(rowsOf(run(copy, ask)));
        expect(byGroup(run(store, ask))).toEqual(byGroup(run(copy, ask)));
    });

    test("a wrong context sum of the totals removes nothing, and today is never a closed day", async () => {
        const store = seeded();
        const before = count(store);
        const wrong = await store.prune({
            now: NOW,
            beforeCheck: ({ db, metricId }) => {
                db.run("UPDATE daily_totals SET context = json_set(context, '$.count', 1) WHERE metric_id = ?", [
                    metricId,
                ]);
            },
        });
        expect(wrong.failed[0]?.message ?? "").toContain("context's count");
        expect(count(store)).toBe(before);

        const plan = await store.prune({ now: NOW, dryRun: true });
        const days = plan.metrics.flatMap((metric) => metric.days.map((day) => day.day));
        expect(days).toHaveLength(4);
        expect(days).not.toContain(new Date(TODAY).toISOString().slice(0, 10));
    });

    test("a dry run writes nothing, and a metric without a rule is never touched", async () => {
        const store = seeded();
        const plain = count(store, "plain.ms");
        const burst = count(store);
        const dry = await store.prune({ now: NOW, dryRun: true });
        expect(dry.moved).toBeGreaterThan(0);
        expect(count(store)).toBe(burst);
        await store.prune({ now: NOW });
        expect(count(store, "plain.ms")).toBe(plain);
        expect(store.catalog().find((entry) => entry.metric === "plain.ms")?.totals).toBeUndefined();
    });

    test("prune --before deletes the plain metrics and moves the ruled ones into totals", async () => {
        const store = seeded();
        const plain = count(store, "plain.ms");
        const all = run(store).rows[0]?.values.count ?? 0;
        const result = await store.prune({ now: NOW, before: TODAY });
        expect(result.removed).toBeGreaterThan(0);
        expect(count(store, "plain.ms")).toBe(plain - result.removed);
        expect(run(store).rows[0]?.values.count).toBe(all);
    });

    test.each(["forever", 30] as const)(
        "an owner's rule of %p set during a pass keeps every later day",
        async (rule) => {
            const store = seeded();
            const all = count(store);
            const result = await store.prune({
                now: NOW,
                beforeCheck: () => store.setKeep("shop", "burst.ms", rule),
            });
            const days = result.metrics[0]?.days ?? [];
            const first = days.find((day) => day.action !== "total");

            expect(days.length).toBeGreaterThan(2);
            expect(result.moved).toBe(first?.events ?? -1);
            expect(count(store)).toBe(all - result.moved);
        }
    );

    test("a context cannot change how it joins while removed days hold it", async () => {
        const store = seeded();
        const keep = { days: 2, dims: ["kind"], context: { count: "max" as const } };
        await store.prune({ now: NOW });

        expect(() => store.define({ project: "shop", metric: "burst.ms", keep })).toThrow("cannot change to max");
        // The same rule again is fine, and the refused one from the spool costs no event.
        store.define({ project: "shop", metric: "burst.ms", keep: { ...KEEP, dims: [...KEEP.dims] } });
        const dir = mkdtempSync(join(tmpdir(), "mx-keep-how-"));
        const define = { v: 1, define: { project: "shop", metric: "burst.ms", keep } };
        const event = { v: 1, project: "shop", metric: "burst.ms", at: TODAY, value: 1 };
        writeFileSync(
            join(dir, "unit-2026-12-20.jsonl"),
            `${SafeJSON.stringify(define)}\n${SafeJSON.stringify(event)}\n`
        );
        const before = count(store);
        drainSpool(store, { dir, now: NOW });
        expect(count(store)).toBe(before + 1);
        expect(store.keepRules()[0]?.producer?.context).toEqual(KEEP.context);
    });

    test("removed days of a range are those it overlaps", async () => {
        const store = seeded();
        await store.prune({ now: NOW });
        const noteFor = (range: { since?: number; until?: number }) =>
            run(store, range).notes?.find((note) => note.includes("answer from daily totals")) ?? "";
        const name = (daysBack: number) => new Date(TODAY - daysBack * DAY).toISOString().slice(0, 10);

        expect(noteFor({ since: TODAY - 3 * DAY, until: TODAY - 2 * DAY })).toStartWith(
            `1 removed day(s) (${name(3)})`
        );
        expect(noteFor({ since: TODAY - 3 * DAY - 1, until: TODAY - 3 * DAY + 1 })).toStartWith(
            `2 removed day(s) (${name(4)} to ${name(3)})`
        );
    });

    test("a context or dim named like something of an object or an aggregate stays a plain name", async () => {
        const store = MetricsStore.open({ path: ":memory:" });
        stores.push(store);
        const keep = { days: 2, dims: ["sum"], context: { toString: "sum" as const } };
        store.define({ project: "shop", metric: "odd.ms", keep });
        const at = TODAY - 5 * DAY;
        const event = (sum: string, value: number, context?: Record<string, number>) => ({
            project: "shop",
            metric: "odd.ms",
            at,
            value,
            dims: { sum },
            ...(context ? { context } : {}),
        });
        store.insert([event("a", 100), event("z", 1)]);
        await store.prune({ now: NOW });
        store.insert([event("a", 5, { toString: 7 })]);
        const late = await store.prune({ now: NOW });

        expect(late.failed).toEqual([]);
        const result = store.query({
            project: "shop",
            metric: "odd.ms",
            aggregates: ["sum"],
            groupBy: ["sum"],
            context: ["toString"],
            limit: 1,
        });
        expect(result.rows).toEqual([{ group: { sum: "a" }, values: { sum: 105 }, context: { toString: 7 } }]);
    });

    test("the owner's rule survives a repeated define, and days need a producer rule", () => {
        const store = seeded();
        store.setKeep("shop", "burst.ms", 30);
        store.define({ project: "shop", metric: "burst.ms", keep: { ...KEEP, dims: ["kind"] } });
        expect(store.keepRules()[0]?.keep).toMatchObject({ days: 30, by: "user" });
        store.setKeep("shop", "burst.ms", "forever");
        expect(store.keepRules()[0]?.keep).toBeUndefined();
        store.setKeep("shop", "burst.ms", "default");
        expect(store.keepRules()[0]?.keep).toMatchObject({ days: 2, by: "producer" });
        expect(() => store.setKeep("shop", "plain.ms", 5)).toThrow("define --keep-days --keep-dim");
        expect(() => store.define({ project: "shop", metric: "x", keep: { days: 0, dims: [] } })).toThrow(
            MetricsInputError
        );
    });

    test("a define line in the spool declares a rule; a bad one is counted", () => {
        const store = seeded(false);
        const dir = mkdtempSync(join(tmpdir(), "mx-keep-spool-"));
        const line = (keep: unknown) =>
            `${SafeJSON.stringify({ v: 1, define: { project: "shop", metric: "burst.ms", keep } })}\n`;
        writeFileSync(join(dir, "unit-2026-12-20.jsonl"), line(KEEP) + line({ days: -1, dims: [] }));
        expect(drainSpool(store, { dir, now: NOW }).bad).toBe(1);
        expect(store.keepRules()[0]?.producer).toEqual({ ...KEEP, dims: ["kind"] });
    });

    test("compact rebuilds only a file with free pages and enough disk", async () => {
        const path = join(mkdtempSync(join(tmpdir(), "mx-compact-")), "metrics.db");
        const store = MetricsStore.open({ path });
        stores.push(store);
        store.insert(
            Array.from({ length: 4_000 }, (_, index) => ({
                project: "shop",
                metric: "burst.ms",
                at: TODAY - DAY,
                value: index,
                dims: { note: "x".repeat(200) },
            }))
        );
        expect(store.compact().done).toBe(false);
        await store.prune({ before: TODAY });
        expect(store.compact({ freeBytes: 1 }).reason).toContain("less than twice");
        const done = store.compact();
        expect(done.done).toBe(true);
        expect(done.freedBytes).toBeGreaterThan(0);
    });

    test("a store from before the keep migration still lists when opened read-only", () => {
        const path = join(mkdtempSync(join(tmpdir(), "mx-old-")), "metrics.db");
        const db = new Database(path);
        runMigrations(db, METRICS_MIGRATIONS.slice(0, 2), { tableName: METRICS_MIGRATION_SCOPE });
        db.run("INSERT INTO projects (name, created_at) VALUES ('shop', 0)");
        db.run("INSERT INTO metrics (project_id, name, created_at) VALUES (1, 'burst.ms', 0)");
        db.close();
        const store = MetricsStore.openReadOnly(path);
        expect(store?.catalog().map((entry) => entry.metric)).toEqual(["burst.ms"]);
        expect(store?.keepRules()).toEqual([]);
        const asked = { project: "shop", metric: "burst.ms" };
        expect(store?.events(asked).rows).toEqual([]);
        expect(store?.query({ ...asked, aggregates: ["count"], context: ["count"] }).rows[0]?.values.count).toBe(0);
        store?.close();
    });
});
