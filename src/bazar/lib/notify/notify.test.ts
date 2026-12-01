import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, DEFAULT_THROTTLE } from "@app/bazar/lib/config/defaults";
import { migrateBazarConfig } from "@app/bazar/lib/config/load";
import type { BazarConfig, NotifyRule } from "@app/bazar/lib/config/types";
import { runOnce } from "@app/bazar/lib/engine/run";
import type { AnyProfile, EngineDeps } from "@app/bazar/lib/engine/types";
import { type NotifyCandidate, planNotifications } from "@app/bazar/lib/notify/plan";
import { renderNotification } from "@app/bazar/lib/notify/render";
import { sendPlanned } from "@app/bazar/lib/notify/send";
import { emptyCoverage } from "@app/bazar/lib/pipeline/define";
import type { Source } from "@app/bazar/lib/sources/types";
import { type BazarDb, openBazarDb } from "@app/bazar/lib/store/db";
import type { RunSnapshot } from "@app/bazar/lib/store/snapshots";
import type { RawListing } from "@app/bazar/lib/types";

const tmp = mkdtempSync(join(tmpdir(), "bazar-notify-"));
const dbs: BazarDb[] = [];

afterAll(() => {
    for (const db of dbs) {
        db.close();
    }
});

const NOW = new Date("2026-12-01T10:00:00.000Z");
const RULES: NotifyRule[] = [
    {
        id: "new-pro",
        events: ["created", "relisted"],
        classes: ["ps5_pro"],
        minConfidence: 0.6,
        price: { maxCzk: 36_000, includeUnknown: true },
    },
    { id: "pro-drop", events: ["price_changed"], classes: ["ps5_pro"], minDropPercent: 3 },
    { id: "pro-restock", events: ["restocked"], classes: ["ps5_pro"], timeSensitive: true },
];

function candidate(over: Partial<NotifyCandidate>): NotifyCandidate {
    return {
        eventId: 1,
        runId: 10,
        kind: "created",
        at: "2026-12-01T09:50:00.000Z",
        listingId: 1,
        key: "bazos:1",
        rootKey: "bazos:1",
        sellerKey: "seller-a",
        class: "ps5_pro",
        confidence: 0.9,
        flags: [],
        price: { kind: "exact", czk: 31_500 },
        oldPrice: null,
        title: "PlayStation 5 Pro 2TB",
        url: "https://example.test/1",
        locality: "Pardubice",
        sourceLabel: "Bazos",
        lowestAnnouncedCzk: null,
        ...over,
    };
}

function plan(
    events: NotifyCandidate[],
    extra: { sentToday?: number; history?: Parameters<typeof planNotifications>[0]["history"] } = {}
) {
    return planNotifications({
        profile: "ps5",
        events,
        rules: RULES,
        throttle: DEFAULT_THROTTLE,
        sentToday: extra.sentToday ?? 0,
        history: extra.history ?? [],
        now: NOW,
    });
}

describe("planNotifications", () => {
    test("rules filter by kind, class, confidence and price", () => {
        const result = plan([
            candidate({ eventId: 1 }),
            candidate({ eventId: 2, key: "bazos:2", rootKey: "bazos:2", sellerKey: "b", class: "ps5_slim" }),
            candidate({ eventId: 3, key: "bazos:3", rootKey: "bazos:3", sellerKey: "c", confidence: 0.3 }),
            candidate({
                eventId: 4,
                key: "bazos:4",
                rootKey: "bazos:4",
                sellerKey: "d",
                price: { kind: "exact", czk: 40_000 },
            }),
            candidate({ eventId: 5, key: "bazos:5", rootKey: "bazos:5", sellerKey: "e", price: { kind: "agreement" } }),
        ]);
        expect(result.send.map((s) => s.candidate.eventId)).toEqual([1, 5]);
        expect(result.held.map((h) => [h.eventId, h.reason])).toEqual([
            [2, "no_rule"],
            [3, "low_confidence"],
            [4, "price_above_max"],
        ]);
    });

    test("a price drop is measured against the lowest announced price", () => {
        const drop = (eventId: number, oldCzk: number, newCzk: number, lowest: number | null) =>
            candidate({
                eventId,
                kind: "price_changed",
                key: `bazos:${eventId}`,
                rootKey: `bazos:${eventId}`,
                sellerKey: `s${eventId}`,
                price: { kind: "exact", czk: newCzk },
                oldPrice: { kind: "exact", czk: oldCzk },
                lowestAnnouncedCzk: lowest,
            });
        const result = plan([
            drop(1, 33_000, 29_900, null),
            drop(2, 33_000, 32_500, null),
            drop(3, 33_000, 31_000, 30_000),
        ]);
        expect(result.send.map((s) => s.dedupeKey)).toEqual(["ps5/pro-drop/bazos:1/29900"]);
        expect(result.held.map((h) => h.reason)).toEqual(["drop_too_small", "not_a_drop"]);
    });

    test("restock dedupe includes the flip run, so a second restock notifies again (G8)", () => {
        const first = plan([candidate({ kind: "restocked", runId: 10 })]);
        const second = plan([candidate({ kind: "restocked", runId: 20, eventId: 9 })], {
            history: [
                {
                    dedupeKey: first.send[0].dedupeKey,
                    ruleId: "pro-restock",
                    rootKey: "bazos:1",
                    sellerKey: "seller-a",
                    reservedAt: "2026-11-30T10:00:00.000Z",
                },
            ],
        });
        expect(first.send[0].dedupeKey).toBe("ps5/pro-restock/bazos:1/run-10");
        expect(second.send[0].dedupeKey).toBe("ps5/pro-restock/bazos:1/run-20");
        expect(second.send[0].timeSensitive).toBe(true);
    });

    test("throttles: stale, cooldown, seller cap, daily cap and digest overflow", () => {
        expect(plan([candidate({ at: "2026-12-01T01:00:00.000Z" })]).held[0].reason).toBe("stale");
        const recent = {
            dedupeKey: "other",
            ruleId: "new-pro",
            rootKey: "bazos:1",
            sellerKey: "x",
            reservedAt: "2026-12-01T09:30:00.000Z",
        };
        expect(plan([candidate({})], { history: [recent] }).held[0].reason).toBe("listing_cooldown");
        const seller = Array.from({ length: 3 }, (_, i) => ({
            ...recent,
            rootKey: `bazos:x${i}`,
            sellerKey: "seller-a",
        }));
        expect(plan([candidate({})], { history: seller }).held[0].reason).toBe("seller_hourly_cap");
        expect(plan([candidate({})], { sentToday: 25 }).held[0].reason).toBe("daily_cap");

        const many = Array.from({ length: 8 }, (_, i) =>
            candidate({ eventId: i + 1, key: `bazos:${i}`, rootKey: `bazos:${i}`, sellerKey: `s${i}` })
        );
        const overflow = plan(many);
        expect(overflow.send.length).toBe(5);
        expect(overflow.digest.length).toBe(3);
    });

    test("far below market wording for price_far_below_band", () => {
        const text = renderNotification({
            dedupeKey: "k",
            ruleId: "new-pro",
            timeSensitive: false,
            candidate: candidate({ flags: ["price_far_below_band"] }),
        });
        expect(text.message).toContain("far below market");
        expect(text.title).toBe("New PS5 PRO on Bazos");
    });
});

describe("reserve before send", () => {
    test("the same plan sent twice dispatches once", async () => {
        const db = openBazarDb({ path: ":memory:" });
        dbs.push(db);
        db.raw.run(
            "INSERT INTO runs (started_at, trigger, tool_version) VALUES ('2026-12-01T09:00:00Z', 'manual', 'test')"
        );
        db.raw.run(
            `INSERT INTO listings (source, source_id, url, title, price_kind, availability, condition, content_hash,
                first_seen_run, first_seen_at, last_seen_run, last_seen_at)
             VALUES ('bazos', '1', 'https://example.test/1', 'PS5 Pro', 'exact', 'listed', 'used', 'h', 1, 'x', 1, 'x')`
        );
        db.raw.run(
            "INSERT INTO events (run_id, at, listing_id, kind) VALUES (1, '2026-12-01T09:50:00Z', 1, 'created')"
        );
        const sent: string[] = [];
        const dispatch = async (event: { id?: string }) => {
            sent.push(event.id ?? "");
            return { delivered: true, sent: ["system" as const] };
        };
        const p = plan([candidate({})]);
        const first = await sendPlanned({ sql: db.raw, plan: p, dispatch, now: () => NOW, freshWithinHours: 6 });
        const second = await sendPlanned({ sql: db.raw, plan: p, dispatch, now: () => NOW, freshWithinHours: 6 });
        expect(first.sent).toBe(1);
        expect(second.sent).toBe(0);
        expect(second.duplicates).toBe(1);
        expect(sent).toEqual(["ps5/new-pro/bazos:1"]);
    });
});

describe("replay", () => {
    const profile: AnyProfile = {
        id: "ps5",
        version: 1,
        classes: ["ps5_pro", "ps5_slim", "ps5_unknown"],
        targets: ["ps5_pro"],
        unknownClass: "ps5_unknown",
        fold: [],
        tiers: [],
        flags: [],
        skuMap: {},
        bands: {},
    };
    const source: Source = {
        id: "bazos",
        label: "Bazos",
        lifecycle: "listing",
        facts: {
            bulkProbe: false,
            descriptionInList: true,
            sellerInList: true,
            soldFlag: false,
            absenceMeansGone: false,
            postedAtReliable: true,
            botProtection: "none",
            paid: false,
        },
        policy: { robots: "unknown", checkedAt: "2026-12-01", note: "test" },
        routeNames: ["api"],
        routeKinds: { api: ["fake"] },
        defaultRoute: "api",
        defaults: {
            pacing: { minGapMs: 0, jitterMs: 0, cooldownMinutes: 1 },
            sweep: { everyMinutes: 0, fullEveryMinutes: 0 },
            options: {},
        },
        queryKey: () => "q1",
        parseQuery: (q) => q,
        read: async () => ({ data: [] }),
        probe: async ({ ids }) => ids.map((sourceId) => ({ sourceId, state: "unknown" as const, why: "test" })),
        detail: async ({ id }) => ({ sourceId: id, state: "unknown", why: "test" }),
    };

    function listing(id: string, title: string, czk: number): RawListing {
        return {
            sourceId: id,
            url: `https://example.test/${id}`,
            title,
            description: null,
            descriptionComplete: false,
            price: { kind: "exact", czk },
            availability: "listed",
            condition: "used",
            imageUrl: null,
            locality: null,
            postedAt: null,
            bumpedAt: null,
            topped: false,
            seller: { key: `seller-${id}`, kind: "private" },
            attributes: {},
            raw: null,
        };
    }

    function snapshot(runId: number, listings: RawListing[]): RunSnapshot {
        return {
            schemaVersion: 1,
            run: {
                id: runId,
                startedAt: "2026-12-01T09:00:00.000Z",
                trigger: "manual",
                profile: "ps5",
                toolVersion: "test",
            },
            reads: [
                {
                    source: "bazos",
                    queryKey: "q1",
                    query: { q: "ps5" },
                    route: "api",
                    depth: "full",
                    status: "ok",
                    complete: true,
                    coverage: emptyCoverage(),
                    startedAt: "2026-12-01T09:00:00.000Z",
                    finishedAt: "2026-12-01T09:00:01.000Z",
                    error: null,
                    listings,
                },
            ],
        };
    }

    test("a replayed snapshot with one new Pro sends exactly one message; a second replay sends none", async () => {
        const db = openBazarDb({ path: ":memory:" });
        dbs.push(db);
        const sent: string[] = [];
        const deps: EngineDeps = {
            sources: { bazos: source },
            profiles: { ps5: profile },
            runRead: async () => Promise.reject(new Error("replay never reads")),
            classify: (_p, input) => ({
                class: input.title.includes("Pro") ? "ps5_pro" : "ps5_slim",
                likely: null,
                confidence: 0.9,
                ruleId: "fake",
                evidence: [],
                flags: [],
                ladderVersion: 1,
                inputHash: input.title,
            }),
            context: () => {
                throw new Error("replay needs no context");
            },
            dispatch: async (event) => {
                sent.push(event.id ?? "");
                return { delivered: true, sent: ["system"] };
            },
            toolVersion: "test",
        };
        const config: BazarConfig = migrateBazarConfig({
            sources: { bazos: { enabled: true } },
            profiles: { ps5: { queries: { bazos: [{ q: "ps5" }] } } },
        });
        let clock = Date.parse("2026-12-01T09:00:00.000Z");
        const now = () => {
            clock += 1000;
            return new Date(clock);
        };
        const run = (snap: RunSnapshot) =>
            runOnce(
                { profile: "ps5", trigger: "replay", db, config, now, replay: snap, lockFile: join(tmp, "lock") },
                deps
            );

        await run(snapshot(1, [listing("1", "PS5 Slim", 9000)]));
        expect(sent).toEqual([]);
        const withPro = snapshot(2, [listing("1", "PS5 Slim", 9000), listing("2", "PlayStation 5 Pro 2TB", 31_000)]);
        await run(withPro);
        expect(sent).toEqual(["ps5/new-pro/bazos:2"]);
        await run(withPro);
        expect(sent).toEqual(["ps5/new-pro/bazos:2"]);
        expect(config.profiles.ps5.notify.rules.map((r) => r.id)).toEqual(
            DEFAULT_CONFIG.profiles.ps5.notify.rules.map((r) => r.id)
        );
    });

    test("migrateBazarConfig is idempotent and keeps user values", () => {
        const once = migrateBazarConfig({
            global: { run: { confirmPerRun: 7 } },
            sources: { bazos: { enabled: false } },
        });
        expect(once.global.run.confirmPerRun).toBe(7);
        expect(once.global.run.detailPerRun).toBe(20);
        expect(once.sources.bazos.enabled).toBe(false);
        expect(migrateBazarConfig(once)).toEqual(once);
        expect(migrateBazarConfig(null)).toEqual(DEFAULT_CONFIG);
    });
});
