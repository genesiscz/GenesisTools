import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBrief } from "@app/bazar/lib/brief";
import { DEFAULT_CONFIG } from "@app/bazar/lib/config/defaults";
import type { BazarConfig } from "@app/bazar/lib/config/types";
import { diffListing, mergeObserved } from "@app/bazar/lib/engine/diff";
import { markGone } from "@app/bazar/lib/engine/gone";
import { runOnce } from "@app/bazar/lib/engine/run";
import { diffSnapshots } from "@app/bazar/lib/engine/snapshot-diff";
import type { AnyProfile, Classifier, EngineDeps, RunReadInput } from "@app/bazar/lib/engine/types";
import {
    netChanges,
    readChanges,
    resolveWindow,
    type WindowEvent,
    type WindowSpec,
    windowCoverage,
} from "@app/bazar/lib/engine/windows";
import type { BazarStepContext } from "@app/bazar/lib/pipeline/context";
import { emptyCoverage } from "@app/bazar/lib/pipeline/define";
import type { ReadStatus, SourceRead } from "@app/bazar/lib/pipeline/read";
import type { ProbeAnswer, Source, SourceLifecycle } from "@app/bazar/lib/sources/types";
import { getEffectiveClass } from "@app/bazar/lib/store/classifications";
import { type BazarDb, openBazarDb } from "@app/bazar/lib/store/db";
import { getListingBySourceId, observedColumns } from "@app/bazar/lib/store/listings";
import { planPrune } from "@app/bazar/lib/store/prune";
import type { ListingRow } from "@app/bazar/lib/store/schema";
import { type RunSnapshot, readSnapshot, type SnapshotRead } from "@app/bazar/lib/store/snapshots";
import type { RawListing } from "@app/bazar/lib/types";
import { ackCursor, applyVerdicts } from "@app/bazar/lib/verdict";
import { SafeJSON } from "@genesiscz/utils/json";

const tmp = mkdtempSync(join(tmpdir(), "bazar-engine-"));
const dbs: BazarDb[] = [];

afterAll(() => {
    for (const db of dbs) {
        db.close();
    }

    rmSync(tmp, { recursive: true, force: true });
});

const PROFILE: AnyProfile = {
    id: "ps5",
    version: 1,
    classes: [
        "ps5_pro",
        "ps5_slim",
        "ps5_original",
        "ps5_unknown",
        "accessory_or_game",
        "not_a_console",
        "wanted_or_rental",
    ],
    targets: ["ps5_pro"],
    unknownClass: "ps5_unknown",
    fold: [],
    tiers: [],
    flags: [],
    skuMap: {},
    bands: {},
};

/** Stands in for package C: "pro" decides ps5_pro, "slim" ps5_slim, anything else is unknown. */
const fakeClassify: Classifier = (_profile, input) => {
    const title = input.title.toLowerCase();
    const cls = title.includes("pro") ? "ps5_pro" : title.includes("slim") ? "ps5_slim" : "ps5_unknown";
    return {
        class: cls,
        likely: null,
        confidence: cls === "ps5_unknown" ? 0.3 : 0.9,
        ruleId: `fake.${cls}`,
        evidence: [],
        flags: cls === "ps5_unknown" ? ["needs_agent"] : [],
        ladderVersion: 1,
        inputHash: Bun.hash(`${title}|${input.descriptionComplete ? input.description : ""}`).toString(16),
    };
};

function raw(sourceId: string, title: string, czk: number | null, extra: Partial<RawListing> = {}): RawListing {
    return {
        sourceId,
        url: `https://example.test/${sourceId}`,
        title,
        description: null,
        descriptionComplete: false,
        price: czk === null ? { kind: "agreement" } : { kind: "exact", czk },
        availability: "listed",
        condition: "used",
        imageUrl: null,
        locality: { text: "Brno", zip: null },
        postedAt: null,
        bumpedAt: null,
        topped: false,
        seller: { key: `seller-${sourceId}`, kind: "private" },
        attributes: {},
        raw: null,
        ...extra,
    };
}

type ReadPlan = (input: RunReadInput) => SourceRead;

function read(status: ReadStatus | "complete", listings: RawListing[]): ReadPlan {
    return (input) => {
        const base = {
            source: input.source.id,
            queryKey: input.source.queryKey(input.query),
            route: input.route,
            depth: input.depth,
            coverage: { ...emptyCoverage(), rows: listings.length },
            startedAt: "2026-12-01T08:00:00.000Z",
            finishedAt: "2026-12-01T08:00:01.000Z",
        };

        if (status === "complete") {
            return { ...base, depth: "full", status: "ok", complete: true, listings };
        }

        if (status === "ok" || status === "partial") {
            return { ...base, status, complete: false, listings };
        }

        return { ...base, status, complete: false, listings: [], error: status };
    };
}

function fakeSource(input: {
    id: string;
    lifecycle?: SourceLifecycle;
    bulkProbe?: boolean;
    absenceMeansGone?: boolean;
    probe?: (ids: readonly string[]) => ProbeAnswer[];
}): Source {
    return {
        id: input.id,
        label: input.id,
        lifecycle: input.lifecycle ?? "listing",
        facts: {
            bulkProbe: input.bulkProbe ?? false,
            descriptionInList: true,
            sellerInList: true,
            soldFlag: false,
            absenceMeansGone: input.absenceMeansGone ?? false,
            postedAtReliable: true,
            botProtection: "none",
            paid: false,
        },
        policy: { robots: "unknown", checkedAt: "2026-12-01", note: "test" },
        routeNames: ["list"],
        routeKinds: { list: ["fake"] },
        defaultRoute: "list",
        defaults: {
            pacing: { minGapMs: 0, jitterMs: 0, cooldownMinutes: 1 },
            sweep: { everyMinutes: 0, fullEveryMinutes: 0 },
            options: {},
        },
        queryKey: (query) => Bun.hash(SafeJSON.stringify(query, { strict: true })).toString(16),
        parseQuery: (query) => query,
        read: async () => ({ data: [] }),
        probe: async ({ ids }) =>
            input.probe
                ? input.probe(ids)
                : ids.map((sourceId) => ({ sourceId, state: "unknown" as const, why: "test" })),
        detail: async ({ id }) => ({ sourceId: id, state: "unknown", why: "test" }),
    };
}

interface Harness {
    db: BazarDb;
    deps: EngineDeps;
    script: ReadPlan[];
    sent: string[];
    clock: { ms: number };
    /** notify defaults to false, except on a replay, where it stays unset as a library caller would leave it. */
    run(extra?: { depth?: "head" | "full"; notify?: boolean; replay?: RunSnapshot }): Promise<number>;
    /** One run with a source filter and `--max-age`, whatever its status. */
    attempt(extra: { sources?: string[]; maxAgeMinutes?: number }): ReturnType<typeof runOnce>;
}

function testConfig(
    sources: Source[],
    input: { run?: Partial<BazarConfig["global"]["run"]>; queries?: Record<string, unknown[]> } = {}
): BazarConfig {
    return {
        ...DEFAULT_CONFIG,
        global: { ...DEFAULT_CONFIG.global, run: { ...DEFAULT_CONFIG.global.run, detailPerRun: 0, ...input.run } },
        sources: Object.fromEntries(sources.map((s) => [s.id, { enabled: true }])),
        profiles: {
            ps5: {
                ...DEFAULT_CONFIG.profiles.ps5,
                queries: input.queries ?? Object.fromEntries(sources.map((s) => [s.id, [{ q: "ps5" }]])),
                notify: { ...DEFAULT_CONFIG.profiles.ps5.notify, rules: [] },
            },
        },
    };
}

function harness(sources: Source[], config?: BazarConfig): Harness {
    const db = openBazarDb({ path: ":memory:" });
    dbs.push(db);
    const script: ReadPlan[] = [];
    const sent: string[] = [];
    const clock = { ms: Date.parse("2026-12-01T08:00:00.000Z") };
    const now = () => {
        clock.ms += 1000;
        return new Date(clock.ms);
    };
    const ctx = (signal: AbortSignal): BazarStepContext => ({
        close: async () => undefined,
        source: "fake",
        http: { get: async () => Promise.reject(new Error("no network in tests")) },
        now,
        signal,
        log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
    });
    const deps: EngineDeps = {
        sources: Object.fromEntries(sources.map((s) => [s.id, s])),
        profiles: { ps5: PROFILE },
        runRead: async (input) => {
            const next = script.shift();

            if (!next) {
                throw new Error("the test scripted no read for this call");
            }

            return next(input);
        },
        classify: fakeClassify,
        context: ({ signal }) => ctx(signal),
        dispatch: async (event) => {
            sent.push(event.id ?? event.title ?? "");
            return { delivered: true, sent: ["system"] };
        },
        toolVersion: "test",
    };
    const cfg: BazarConfig = config ?? testConfig(sources);
    return {
        db,
        deps,
        script,
        sent,
        clock,
        attempt(extra) {
            return runOnce(
                {
                    profile: "ps5",
                    trigger: "manual",
                    db,
                    config: cfg,
                    now,
                    lockFile: join(tmp, `lock-${dbs.length}`),
                    snapshotRoot: join(tmp, "snapshots"),
                    requestLogRoot: join(tmp, "requests"),
                    notify: false,
                    ...extra,
                },
                deps
            );
        },
        async run(extra = {}) {
            const result = await runOnce(
                {
                    profile: "ps5",
                    trigger: "manual",
                    db,
                    config: cfg,
                    now,
                    lockFile: join(tmp, `lock-${dbs.length}`),
                    snapshotRoot: join(tmp, "snapshots"),
                    requestLogRoot: join(tmp, "requests"),
                    notify: extra.replay ? extra.notify : (extra.notify ?? false),
                    depth: extra.depth,
                    replay: extra.replay,
                },
                deps
            );

            if (result.status !== "finished") {
                throw new Error(`run did not finish: ${result.status}`);
            }

            return result.runId;
        },
    };
}

function count(db: BazarDb, where: string): number {
    return db.raw.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM events WHERE ${where}`).get()?.n ?? 0;
}

function listing(db: BazarDb, source: string, id: string): ListingRow {
    const row = getListingBySourceId(db.raw, source, id);

    if (!row) {
        throw new Error(`listing ${source}:${id} missing`);
    }

    return row;
}

function stored(r: RawListing, extra: Partial<ListingRow> = {}): ListingRow {
    return {
        id: 1,
        source: "bazos",
        source_id: r.sourceId,
        ...observedColumns(r),
        state: "active",
        seeded: 0,
        first_seen_run: 1,
        first_seen_at: "2026-12-01T08:00:00.000Z",
        last_seen_run: 1,
        last_seen_at: "2026-12-01T08:00:00.000Z",
        missing_since_run: null,
        absent_reads: 0,
        last_probed_at: null,
        title_folded: null,
        gone_at: null,
        gone_reason: null,
        repost_of: null,
        ...extra,
    };
}

describe("diffListing", () => {
    test("price changes only between two exact prices", () => {
        const prev = stored(raw("1", "PS5 Pro", 30000));
        expect(diffListing(prev, raw("1", "PS5 Pro", 29000)).map((d) => d.kind)).toEqual(["price_changed"]);
        expect(diffListing(prev, raw("1", "PS5 Pro", 30000))).toEqual([]);
        expect(diffListing(prev, raw("1", "PS5 Pro", null))).toEqual([]);
    });

    test("availability moves by lifecycle, unknown moves nothing", () => {
        const listed = stored(raw("1", "PS5 Pro", 30000));
        expect(
            diffListing(listed, raw("1", "PS5 Pro", 30000, { availability: "reserved" })).map((d) => d.kind)
        ).toEqual(["reserved"]);
        const reserved = stored(raw("1", "PS5 Pro", 30000, { availability: "reserved" }));
        expect(diffListing(reserved, raw("1", "PS5 Pro", 30000)).map((d) => d.kind)).toEqual(["unreserved"]);
        const out = stored(raw("1", "PS5 Pro", 30000, { availability: "out_of_stock" }));
        expect(diffListing(out, raw("1", "PS5 Pro", 30000, { availability: "in_stock" })).map((d) => d.kind)).toEqual([
            "restocked",
        ]);
        const stocked = stored(raw("1", "PS5 Pro", 30000, { availability: "in_stock" }));
        expect(
            diffListing(stocked, raw("1", "PS5 Pro", 30000, { availability: "out_of_stock" })).map((d) => d.kind)
        ).toEqual(["sold_out"]);
        expect(diffListing(stocked, raw("1", "PS5 Pro", 30000, { availability: "unknown" }))).toEqual([]);
    });

    test("edited by content hash, bumped by bumpedAt, never by postedAt or topped", () => {
        const prev = stored(raw("1", "PS5 Pro", 30000, { bumpedAt: "2026-12-01T07:00:00Z", postedAt: "2026-11-30" }));
        expect(
            diffListing(
                prev,
                raw("1", "PS5 Pro", 30000, { bumpedAt: "2026-12-01T07:00:00Z", postedAt: "2026-12-01", topped: true })
            )
        ).toEqual([]);
        expect(
            diffListing(prev, raw("1", "PS5 Pro", 30000, { bumpedAt: "2026-12-01T09:00:00Z" })).map((d) => d.kind)
        ).toEqual(["bumped"]);
        expect(
            diffListing(prev, raw("1", "PS5 Slim", 30000, { bumpedAt: "2026-12-01T07:00:00Z" })).map((d) => d.kind)
        ).toEqual(["edited"]);
        const complete = stored(raw("1", "PS5 Pro", 30000, { description: "Full text.", descriptionComplete: true }));
        expect(
            diffListing(complete, raw("1", "PS5 Pro", 30000, { description: "Full", descriptionComplete: false }))
        ).toEqual([]);
    });

    test("an empty complete description keeps the stored text and is not an edit", () => {
        const complete = stored(raw("1", "PS5 Pro", 30000, { description: "Full text.", descriptionComplete: true }));
        const empty = raw("1", "PS5 Pro", 30000, { description: null, descriptionComplete: true });
        expect(diffListing(complete, empty)).toEqual([]);
        expect(mergeObserved(complete, empty).description).toBe("Full text.");
        expect(mergeObserved(complete, empty).content_hash).toBe(complete.content_hash);
    });
});

describe("netChanges", () => {
    const event = (id: number, kind: string): WindowEvent => ({
        id,
        run_id: 1,
        at: `2026-12-01T08:00:0${id}.000Z`,
        listing_id: 1,
        kind,
        profile: "",
        old_json: null,
        new_json: null,
        class_at_event: null,
        dedupe: "",
        source: "bazos",
        source_id: "1",
        current_class: null,
        decided_by: null,
    });

    test("the last lifecycle event decides: removed then relisted is relisted, not removed", () => {
        expect(netChanges([event(1, "removed"), event(2, "relisted")])[0].net).toBe("relisted");
        expect(netChanges([event(1, "created"), event(2, "removed"), event(3, "relisted")])[0].net).toBe("created");
        expect(netChanges([event(1, "created"), event(2, "removed")])[0].net).toBe("came_and_went");
        expect(netChanges([event(1, "relisted"), event(2, "removed")])[0].net).toBe("removed");
        expect(netChanges([event(1, "removed"), event(2, "relisted"), event(3, "removed")])[0].kinds).toEqual([
            "removed",
            "relisted",
            "removed",
        ]);
    });

    test("within an opposing availability pair the later event decides", () => {
        expect(netChanges([event(1, "restocked"), event(2, "sold_out")])[0].net).toBe("sold_out");
        expect(netChanges([event(1, "sold_out"), event(2, "restocked")])[0].net).toBe("restocked");
        expect(netChanges([event(1, "reserved"), event(2, "unreserved")])[0].net).toBe("unreserved");
        expect(netChanges([event(1, "unreserved"), event(2, "reserved")])[0].net).toBe("reserved");
        expect(netChanges([event(1, "restocked"), event(2, "sold_out"), event(3, "price_changed")])[0].net).toBe(
            "sold_out"
        );
    });
});

describe("diffSnapshots", () => {
    const snapshot = (id: number, queryKeys: string[]): RunSnapshot => ({
        schemaVersion: 1,
        run: { id, startedAt: "2026-12-01T08:00:00.000Z", trigger: "manual", profile: "ps5", toolVersion: "test" },
        reads: queryKeys.map(
            (queryKey): SnapshotRead => ({
                source: "bazos",
                queryKey,
                query: {},
                route: "list",
                depth: "full",
                status: "ok",
                complete: true,
                coverage: emptyCoverage(),
                startedAt: "2026-12-01T08:00:00.000Z",
                finishedAt: "2026-12-01T08:00:01.000Z",
                error: null,
                listings: [raw(`${id}`, "PS5 Pro", 30000)],
            })
        ),
    });

    test("refuses two runs that share no query, and names the queries only one run read", () => {
        const none = diffSnapshots({ from: snapshot(1, ["a"]), to: snapshot(2, ["b"]), source: "bazos" });
        expect(none.ok).toBe(false);

        const some = diffSnapshots({ from: snapshot(1, ["a", "old"]), to: snapshot(2, ["a", "new"]), source: "bazos" });
        expect(some).toMatchObject({ ok: true, unmatched: { from: ["old"], to: ["new"] } });
    });
});

describe("runOnce", () => {
    test("a seeding read writes no created event; the next new listing does", async () => {
        const h = harness([fakeSource({ id: "bazos" })]);
        h.script.push(read("complete", [raw("1", "PS5 Pro", 30000), raw("2", "PS5 Slim", 9000)]));
        await h.run();
        expect(count(h.db, "kind = 'created'")).toBe(0);
        expect(listing(h.db, "bazos", "1").seeded).toBe(1);

        h.script.push(
            read("complete", [raw("1", "PS5 Pro", 30000), raw("2", "PS5 Slim", 9000), raw("3", "PS5 Pro 2TB", 28000)])
        );
        const second = await h.run();
        expect(count(h.db, `kind = 'created' AND run_id = ${second}`)).toBe(1);
        expect(count(h.db, `kind = 'created' AND class_at_event = 'ps5_pro'`)).toBe(1);
    });

    const nonComplete: Array<ReadStatus> = ["ok", "partial", "blocked", "schema_changed", "failed", "skipped_cooldown"];

    for (const status of nonComplete) {
        test(`a ${status} read that is not complete removes nothing and changes no listing state`, async () => {
            const h = harness([
                fakeSource({
                    id: "bazos",
                    probe: (ids) => ids.map((sourceId) => ({ sourceId, state: "gone", reason: "http_404" })),
                }),
            ]);
            h.script.push(read("complete", [raw("1", "PS5 Pro", 30000), raw("2", "PS5 Slim", 9000)]));
            await h.run();
            const before = h.db.raw
                .query<{ id: number; state: string; absent_reads: number }, []>(
                    "SELECT id, state, absent_reads FROM listings ORDER BY id"
                )
                .all();
            h.script.push(read(status, [raw("1", "PS5 Pro", 30000)]));
            await h.run();
            const after = h.db.raw
                .query<{ id: number; state: string; absent_reads: number }, []>(
                    "SELECT id, state, absent_reads FROM listings ORDER BY id"
                )
                .all();
            expect(count(h.db, "kind IN ('removed', 'delisted')")).toBe(0);
            expect(after).toEqual(before);
        });
    }

    test("a complete read without a listing marks it missing; a gone probe removes it", async () => {
        let answer: ProbeAnswer["state"] = "unknown";
        const h = harness([
            fakeSource({
                id: "bazos",
                probe: (ids) =>
                    ids.map((sourceId) =>
                        answer === "gone"
                            ? { sourceId, state: "gone", reason: "http_404" }
                            : { sourceId, state: "unknown", why: "test" }
                    ),
            }),
        ]);
        h.script.push(read("complete", [raw("1", "PS5 Pro", 30000), raw("2", "PS5 Slim", 9000)]));
        await h.run();
        h.script.push(read("complete", [raw("1", "PS5 Pro", 30000)]));
        await h.run();
        expect(listing(h.db, "bazos", "2").state).toBe("missing");
        expect(count(h.db, "kind = 'removed'")).toBe(0);

        answer = "gone";
        h.script.push(read("complete", [raw("1", "PS5 Pro", 30000)]));
        await h.run();
        expect(listing(h.db, "bazos", "2").state).toBe("gone");
        expect(count(h.db, "kind = 'removed'")).toBe(1);

        const gone = listing(h.db, "bazos", "2");
        const tx = { sql: h.db.raw, runId: 1, at: "2026-12-31T00:00:00.000Z", source: fakeSource({ id: "bazos" }) };
        expect(markGone(tx, gone, "http_404")).toBe(false);
        expect(listing(h.db, "bazos", "2").gone_at).toBe(gone.gone_at);
    });

    test("an alive probe answer with new text reclassifies the listing in the same run", async () => {
        let alive = false;
        const h = harness([
            fakeSource({
                id: "bazos",
                probe: (ids) =>
                    ids.map((sourceId) =>
                        alive
                            ? { sourceId, state: "alive", listing: raw(sourceId, "PS5 Pro 2TB", 30000) }
                            : { sourceId, state: "unknown", why: "test" }
                    ),
            }),
        ]);
        h.script.push(read("complete", [raw("1", "PS5 Slim", 9000), raw("2", "PS5 Slim", 9000)]));
        await h.run();
        alive = true;
        h.script.push(read("complete", [raw("1", "PS5 Slim", 9000)]));
        await h.run();
        const row = listing(h.db, "bazos", "2");
        expect(row.state).toBe("active");
        expect(getEffectiveClass(h.db.raw, row.id, "ps5")?.class).toBe("ps5_pro");
    });

    test("the probe budget bounds bulk probes of active targets too", async () => {
        const asked: string[][] = [];
        const bulk = () =>
            fakeSource({
                id: "bazos",
                bulkProbe: true,
                probe: (ids) => {
                    asked.push([...ids]);
                    return ids.map((sourceId) => ({ sourceId, state: "unknown", why: "test" }));
                },
            });
        const pros = [raw("1", "PS5 Pro", 30000), raw("2", "PS5 Pro", 30000), raw("3", "PS5 Pro", 30000)];

        const one = bulk();
        const h = harness([one], testConfig([one], { run: { confirmPerRun: 1 } }));
        h.script.push(read("complete", pros));
        await h.run();
        expect(asked.map((ids) => ids.length)).toEqual([1]);

        asked.length = 0;
        const none = bulk();
        const h0 = harness([none], testConfig([none], { run: { confirmPerRun: 0 } }));
        h0.script.push(read("complete", pros));
        await h0.run();
        expect(asked).toEqual([]);
    });

    test("a listing that just answered alive is not asked again by the same run's active fill", async () => {
        const asked: string[][] = [];
        const bulk = fakeSource({
            id: "bazos",
            bulkProbe: true,
            probe: (ids) => {
                asked.push([...ids]);
                return ids.map((sourceId) => ({
                    sourceId,
                    state: "alive",
                    listing: raw(sourceId, "PS5 Pro", 30000),
                }));
            },
        });
        const h = harness([bulk], testConfig([bulk], { run: { confirmPerRun: 5, minRowsShare: 0 } }));
        h.script.push(read("complete", [raw("1", "PS5 Pro", 30000)]));
        await h.run();
        asked.length = 0;
        h.script.push(read("complete", []));
        await h.run();
        expect(asked).toEqual([["1"]]);
    });

    test("every source's missing listings are probed before a bulkProbe source fills the budget with active ones", async () => {
        const asked: Record<string, string[][]> = { bazos: [], sbazar: [] };
        const make = (id: "bazos" | "sbazar", bulkProbe: boolean) =>
            fakeSource({
                id,
                bulkProbe,
                probe: (ids) => {
                    asked[id]?.push([...ids]);
                    return ids.map((sourceId) => ({ sourceId, state: "unknown", why: "test" }));
                },
            });
        const bazos = make("bazos", true);
        const sbazar = make("sbazar", false);
        const h = harness([bazos, sbazar], testConfig([bazos, sbazar], { run: { confirmPerRun: 2, minRowsShare: 0 } }));
        const pros = [raw("1", "PS5 Pro", 30000), raw("2", "PS5 Pro", 30000), raw("3", "PS5 Pro", 30000)];
        h.script.push(read("complete", pros), read("complete", [raw("s1", "PS5 Pro", 30000)]));
        await h.run();
        asked.bazos = [];
        asked.sbazar = [];

        h.script.push(read("complete", pros), read("complete", []));
        await h.run();

        expect(asked.sbazar).toEqual([["s1"]]);
        expect(asked.bazos.flat()).toHaveLength(1);
    });

    test("an unknown probe answer records the attempt, so the next run asks the next missing listing", async () => {
        const asked: string[][] = [];
        const source = fakeSource({
            id: "bazos",
            probe: (ids) => {
                asked.push([...ids]);
                return ids.map((sourceId) => ({ sourceId, state: "unknown", why: "test" }));
            },
        });
        const h = harness([source], testConfig([source], { run: { confirmPerRun: 1, minRowsShare: 0 } }));
        h.script.push(read("complete", [raw("1", "PS5 Slim 1", 9000), raw("2", "PS5 Slim 2", 9000)]));
        await h.run();

        for (let i = 0; i < 3; i++) {
            h.script.push(read("complete", []));
            await h.run();
        }

        expect(asked).toEqual([["1"], ["2"], ["1"]]);
    });

    test("a bazaar ad absent from two complete reads stays missing even when the list is authoritative", async () => {
        const h = harness([fakeSource({ id: "bazos", absenceMeansGone: true })]);
        h.script.push(read("complete", [raw("1", "PS5 Pro", 30000), raw("2", "PS5 Slim", 9000)]));
        await h.run();
        h.script.push(read("complete", [raw("1", "PS5 Pro", 30000)]));
        await h.run();
        h.script.push(read("complete", [raw("1", "PS5 Pro", 30000)]));
        await h.run();
        expect(count(h.db, "kind = 'removed'")).toBe(0);
        expect(listing(h.db, "bazos", "2").state).toBe("missing");
    });

    test("a complete read far below the recent median counts as partial and marks nothing missing", async () => {
        const h = harness([fakeSource({ id: "bazos" })]);
        const ten = Array.from({ length: 10 }, (_, i) => raw(`m${i}`, `PS5 Slim ${i}`, 9000));
        h.script.push(read("complete", ten));
        await h.run();
        h.script.push(read("complete", ten.slice(0, 3)));
        await h.run();
        const states = h.db.raw.query<{ state: string }, []>("SELECT DISTINCT state FROM listings").all();
        expect(states).toEqual([{ state: "active" }]);
        expect(
            h.db.raw.query<{ status: string }, []>("SELECT status FROM reads ORDER BY run_id DESC LIMIT 1").get()
                ?.status
        ).toBe("partial");
    });

    test("an even history uses the mean of the two middle counts", async () => {
        const h = harness([fakeSource({ id: "bazos" })]);
        const all = Array.from({ length: 100 }, (_, i) => raw(`e${i}`, `PS5 Slim ${i}`, 9000));
        h.script.push(read("complete", all.slice(0, 20)));
        await h.run();
        h.script.push(read("complete", all));
        await h.run();
        h.script.push(read("complete", all.slice(0, 40)));
        await h.run();
        expect(
            h.db.raw.query<{ status: string }, []>("SELECT status FROM reads ORDER BY run_id DESC LIMIT 1").get()
                ?.status
        ).toBe("ok");
    });

    test("a drop that lasts three reads becomes the query's new baseline", async () => {
        const h = harness([fakeSource({ id: "bazos" })]);
        const ten = Array.from({ length: 10 }, (_, i) => raw(`m${i}`, `PS5 Slim ${i}`, 9000));
        h.script.push(read("complete", ten));
        await h.run();

        for (let i = 0; i < 3; i++) {
            h.script.push(read("complete", ten.slice(0, 3)));
            await h.run();
            expect(
                h.db.raw.query<{ status: string }, []>("SELECT status FROM reads ORDER BY run_id DESC LIMIT 1").get()
                    ?.status
            ).toBe("partial");
        }

        h.script.push(read("complete", ten.slice(0, 3)));
        await h.run();
        expect(
            h.db.raw.query<{ status: string }, []>("SELECT status FROM reads ORDER BY run_id DESC LIMIT 1").get()
                ?.status
        ).toBe("ok");
        expect(listing(h.db, "bazos", "m9").state).toBe("missing");
    });

    test("a restarted baseline holds however many partial reads of the source follow it", async () => {
        const h = harness([fakeSource({ id: "bazos" })]);
        const ten = Array.from({ length: 10 }, (_, i) => raw(`m${i}`, `PS5 Slim ${i}`, 9000));
        h.script.push(read("complete", ten));
        await h.run();

        for (let i = 0; i < 4; i++) {
            h.script.push(read("complete", ten.slice(0, 3)));
            await h.run();
        }

        // More partial reads than any fixed window of newest reads: the restart above must still count.
        for (let i = 0; i < 45; i++) {
            h.script.push((input) => ({ ...read("partial", ten.slice(0, 3))(input), depth: "full" }));
            await h.run();
        }

        h.script.push(read("complete", ten.slice(0, 3)));
        await h.run();
        expect(lastReadStatus(h)).toBe("ok");
    });

    function lastReadStatus(h: Harness): string | undefined {
        return h.db.raw.query<{ status: string }, []>("SELECT status FROM reads ORDER BY run_id DESC LIMIT 1").get()
            ?.status;
    }

    test("a source's own partial reads never count toward a sustained drop", async () => {
        const h = harness([fakeSource({ id: "bazos" })]);
        const ten = Array.from({ length: 10 }, (_, i) => raw(`m${i}`, `PS5 Slim ${i}`, 9000));
        h.script.push(read("complete", ten));
        await h.run();

        for (let i = 0; i < 3; i++) {
            h.script.push((input) => ({ ...read("partial", ten.slice(0, 3))(input), depth: "full" }));
            await h.run();
        }

        h.script.push(read("complete", ten.slice(0, 3)));
        await h.run();
        expect(lastReadStatus(h)).toBe("partial");
        expect(listing(h.db, "bazos", "m9").state).toBe("active");
    });

    test("an empty answer that lasts five guard downgrades becomes the query's new baseline", async () => {
        const h = harness([fakeSource({ id: "bazos" })]);
        const ten = Array.from({ length: 10 }, (_, i) => raw(`m${i}`, `PS5 Slim ${i}`, 9000));
        h.script.push(read("complete", ten));
        await h.run();

        for (let i = 0; i < 5; i++) {
            h.script.push(read("complete", []));
            await h.run();
            expect(lastReadStatus(h)).toBe("partial");
            expect(listing(h.db, "bazos", "m9").state).toBe("active");
        }

        h.script.push(read("complete", []));
        await h.run();
        expect(lastReadStatus(h)).toBe("ok");
        expect(listing(h.db, "bazos", "m9").state).toBe("missing");
    });

    test("a SKU another query still lists is neither delisted nor relisted in the same run", async () => {
        const datart = fakeSource({ id: "datart", lifecycle: "stock" });
        const h = harness([datart], testConfig([datart], { queries: { datart: [{ q: "a" }, { q: "b" }] } }));
        const sku = (id: string) =>
            raw(id, `PS5 Pro ${id}`, 21000, { availability: "in_stock", seller: { key: null, kind: "shop" } });
        h.script.push(read("complete", [sku("A"), sku("B")]), read("complete", [sku("B"), sku("C")]));
        await h.run();
        h.script.push(read("complete", [sku("A")]), read("partial", [sku("C")]));
        await h.run();
        expect(listing(h.db, "datart", "B").absent_reads).toBe(1);
        h.script.push(read("complete", [sku("A")]), read("complete", [sku("B"), sku("C")]));
        await h.run();
        expect(count(h.db, "kind IN ('delisted', 'relisted')")).toBe(0);
        expect(listing(h.db, "datart", "B").state).toBe("active");
    });

    test("a repost links to its predecessor behind more than 50 newer removed ads of the seller", async () => {
        const h = harness([fakeSource({ id: "bazos" })]);
        const seller = { key: "seller-shared", kind: "private" as const };
        const title = "PlayStation 5 Pro digital edition";
        const others = Array.from({ length: 60 }, (_, i) =>
            raw(`x${i}`, `Ovladac DualSense cislo ${i}`, 1500, { seller })
        );
        h.script.push(read("complete", [raw("orig", title, 30000, { seller }), ...others]));
        await h.run();
        h.db.raw.run(
            "UPDATE listings SET state = 'gone', gone_at = '2026-11-01T00:00:00.000Z' WHERE source_id = 'orig'"
        );
        h.db.raw.run(
            "UPDATE listings SET state = 'gone', gone_at = '2026-11-02T00:00:00.000Z' WHERE source_id != 'orig'"
        );
        h.script.push(read("complete", [raw("new", title, 29000, { seller })]));
        await h.run();
        expect(listing(h.db, "bazos", "new").repost_of).toBe(listing(h.db, "bazos", "orig").id);
    });

    test("a stock SKU absent from two complete reads is delisted with not_listed", async () => {
        const h = harness([fakeSource({ id: "datart", lifecycle: "stock" })]);
        const sku = (id: string) =>
            raw(id, `PS5 Pro ${id}`, 21000, { availability: "in_stock", seller: { key: null, kind: "shop" } });
        h.script.push(read("complete", [sku("A"), sku("B")]));
        await h.run();
        h.script.push(read("complete", [sku("A")]));
        await h.run();
        expect(count(h.db, "kind = 'delisted'")).toBe(0);
        h.script.push(read("complete", [sku("A")]));
        await h.run();
        expect(count(h.db, "kind = 'delisted' AND new_json LIKE '%not_listed%'")).toBe(1);
        expect(count(h.db, "kind = 'removed'")).toBe(0);
    });
});

describe("windows", () => {
    async function threeCreatedRuns(perRun: number) {
        const h = harness([fakeSource({ id: "bazos" })]);
        const all: RawListing[] = [raw("seed", "PS5 Slim", 9000)];
        h.script.push(read("complete", [...all]));
        const runs = [await h.run()];

        for (let r = 0; r < 3; r++) {
            for (let i = 0; i < perRun; i++) {
                all.push(raw(`r${r}-${i}`, `PS5 Pro ${r}-${i}`, 30000 + i));
            }

            h.script.push(read("complete", [...all]));
            runs.push(await h.run());
        }

        return { h, runs, all };
    }

    function windowIds(h: Harness, spec: WindowSpec): number[] {
        const window = resolveWindow(h.db.raw, spec);
        return [...new Set(readChanges(h.db.raw, { window, profile: "ps5", limit: 1000 }).events.map((e) => e.run_id))];
    }

    test("runs, since, sinceRun and cursor resolve to the right finished runs", async () => {
        const { h, runs } = await threeCreatedRuns(2);
        const [, r1, r2, r3] = runs;
        expect(windowIds(h, { mode: "runs", n: 1 })).toEqual([r3]);
        expect(windowIds(h, { mode: "runs", n: 3 })).toEqual([r1, r2, r3]);
        expect(windowIds(h, { mode: "sinceRun", runId: r1 })).toEqual([r2, r3]);

        const r1Finished = h.db.raw
            .query<{ finished_at: string }, [number]>("SELECT finished_at FROM runs WHERE id = ?")
            .get(r1);
        expect(windowIds(h, { mode: "since", cutoff: new Date(r1Finished?.finished_at ?? "") })).toEqual([r2, r3]);

        expect(windowIds(h, { mode: "cursor", name: "agent" })).toEqual([r1, r2, r3]);
        ackCursor(h.db.raw, { name: "agent", runId: r2, now: new Date() });
        expect(windowIds(h, { mode: "cursor", name: "agent" })).toEqual([r3]);
    });

    function insertUnfinishedRun(h: Harness): number {
        h.db.raw.run(
            "INSERT INTO runs (started_at, trigger, tool_version) VALUES ('2026-12-01T09:00:00Z', 'manual', 'test')"
        );
        return h.db.raw.query<{ id: number }, []>("SELECT MAX(id) AS id FROM runs").get()?.id ?? 0;
    }

    test("a crashed run's events are never in a window (G8)", async () => {
        const { h, runs, all } = await threeCreatedRuns(1);
        const crashed = insertUnfinishedRun(h);
        h.script.push(read("complete", [...all, raw("late", "PS5 Pro late", 31000)]));
        const late = await h.run();
        // Written after the later run finished, so the unfinished run sits inside the window and keeps its event.
        h.db.raw.run(
            "INSERT INTO events (run_id, at, listing_id, kind) VALUES (?, '2026-12-01T09:00:01Z', ?, 'edited')",
            [crashed, listing(h.db, "bazos", "seed").id]
        );
        expect(windowIds(h, { mode: "runs", n: 10 })).toEqual([...runs.slice(1), late]);
        const cursor = windowIds(h, { mode: "cursor", name: "fresh" });
        expect(cursor).toContain(late);
        expect(cursor).not.toContain(crashed);
    });

    test("the next run adopts a crashed run's created event, so it reaches a window", async () => {
        const { h, all } = await threeCreatedRuns(1);
        const crashed = insertUnfinishedRun(h);
        h.db.raw.run(
            "INSERT INTO events (run_id, at, listing_id, kind) VALUES (?, '2026-12-01T09:00:01Z', ?, 'created')",
            [crashed, listing(h.db, "bazos", "seed").id]
        );
        h.script.push(read("complete", [...all]));
        const next = await h.run();
        expect(count(h.db, `run_id = ${crashed}`)).toBe(0);
        expect(count(h.db, `run_id = ${next} AND kind = 'created'`)).toBe(1);
        expect(windowIds(h, { mode: "runs", n: 1 })).toEqual([next]);
    });

    test("an adopted event reaches a cursor acknowledged on a later verdict-time event", async () => {
        const { h, runs, all } = await threeCreatedRuns(1);
        const crashed = insertUnfinishedRun(h);
        const seed = listing(h.db, "bazos", "seed").id;
        h.db.raw.run(
            "INSERT INTO events (run_id, at, listing_id, kind) VALUES (?, '2026-12-01T09:00:01Z', ?, 'created')",
            [crashed, seed]
        );
        // A verdict after the crash writes on the newest finished run, above the crashed event's id.
        h.db.raw.run(
            "INSERT INTO events (run_id, at, listing_id, kind, profile, dedupe) VALUES (?, '2026-12-01T09:00:02Z', ?, 'reclassified', 'ps5', 'v')",
            [runs[runs.length - 1], seed]
        );
        const verdictEvent = h.db.raw.query<{ id: number }, []>("SELECT MAX(id) AS id FROM events").get()?.id ?? 0;
        ackCursor(h.db.raw, { name: "agent", eventId: verdictEvent, now: new Date() });
        h.script.push(read("complete", [...all]));
        const next = await h.run();
        const window = resolveWindow(h.db.raw, { mode: "cursor", name: "agent" });
        const events = readChanges(h.db.raw, { window, profile: "ps5", limit: 1000 }).events;
        expect(events.filter((e) => e.kind === "created" && e.listing_id === seed).map((e) => e.run_id)).toEqual([
            next,
        ]);
    });

    test("a cursor window covers the acknowledged run while it shows later events of that run", async () => {
        const { h, runs } = await threeCreatedRuns(2);
        const r3 = runs[3];
        const first = h.db.raw
            .query<{ id: number }, [number]>("SELECT MIN(id) AS id FROM events WHERE run_id = ?")
            .get(r3);
        ackCursor(h.db.raw, { name: "half", eventId: first?.id ?? 0, now: new Date() });
        const crashed = insertUnfinishedRun(h);
        h.db.raw.run(
            `INSERT INTO reads (run_id, query_id, source, route, depth, status, complete, rows_seen, requests, started_at, finished_at)
             SELECT ?, query_id, source, route, depth, status, complete, rows_seen, requests, started_at, finished_at
             FROM reads WHERE run_id = ?`,
            [crashed, r3]
        );
        const window = resolveWindow(h.db.raw, { mode: "cursor", name: "half" });
        expect(readChanges(h.db.raw, { window, profile: "ps5", limit: 1000 }).events.length).toBe(1);
        const coverage = windowCoverage(h.db.raw, { window, sources: ["bazos"], now: new Date() });
        expect(coverage.bazos).toMatchObject({
            reads: 1,
            completeReads: 1,
            removalsKnown: "yes",
            lastCompleteRunId: r3,
        });
    });

    test("the bound is in the SQL: rows read match the window, not the table", async () => {
        const { h } = await threeCreatedRuns(40);
        const total = count(h.db, "1 = 1");
        expect(total).toBe(120);
        const window = resolveWindow(h.db.raw, { mode: "runs", n: 1 });
        expect(readChanges(h.db.raw, { window, profile: "ps5", limit: 1000 }).rowsRead).toBe(40);
        const limited = readChanges(h.db.raw, { window, profile: "ps5", limit: 10 });
        expect(limited.rowsRead).toBe(11);
        expect(limited.events.length).toBe(10);
        expect(limited.hasMore).toBe(true);
    });
});

describe("verdicts", () => {
    test("a verdict overrides the ladder until the text changes, then it is stale", async () => {
        const h = harness([fakeSource({ id: "bazos" })]);
        h.script.push(read("complete", [raw("7", "PlayStation 5 2TB", 31000)]));
        await h.run();
        const row = listing(h.db, "bazos", "7");
        const ladder = getEffectiveClass(h.db.raw, row.id, "ps5");
        expect(ladder?.class).toBe("ps5_unknown");

        const refused = applyVerdicts({
            sql: h.db.raw,
            profileId: "ps5",
            profile: PROFILE,
            classify: fakeClassify,
            author: "user",
            rows: [{ key: "bazos:7", inputHash: "nope", class: "ps5_pro" }],
            now: new Date(),
        });
        expect(refused[0]).toMatchObject({ status: "refused", reason: "stale_input_hash" });

        const applied = applyVerdicts({
            sql: h.db.raw,
            profileId: "ps5",
            profile: PROFILE,
            classify: fakeClassify,
            author: "agent:test",
            rows: [
                {
                    key: "bazos:7",
                    inputHash: ladder?.input_hash ?? "",
                    class: "ps5_pro",
                    note: "CFI-7121 in the photo",
                },
            ],
            now: new Date(),
        });
        expect(applied[0]).toMatchObject({ status: "applied", from: "ps5_unknown", to: "ps5_pro", reclassified: true });
        expect(getEffectiveClass(h.db.raw, row.id, "ps5")?.decided_by).toBe("verdict");
        expect(count(h.db, "kind = 'reclassified' AND class_at_event = 'ps5_pro' AND dedupe LIKE 'verdict:%'")).toBe(1);

        h.script.push(read("complete", [raw("7", "PlayStation 5 2TB s mechanikou", 31000)]));
        await h.run();
        const after = getEffectiveClass(h.db.raw, row.id, "ps5");
        expect(after?.decided_by).toBe("ladder");
        expect(after?.verdict_stale).toBe(1);
        const { brief } = buildBrief({
            sql: h.db.raw,
            profileId: "ps5",
            profile: PROFILE,
            targets: ["ps5_pro"],
            window: { mode: "runs", n: 1 },
            sources: ["bazos"],
            now: new Date(),
        });
        expect(brief.needsVerdict.find((n) => n.key === "bazos:7")?.why).toContain("verdict_stale");
    });
});

describe("--max-age", () => {
    test("a run over one source does not make a later run over every source fresh", async () => {
        const h = harness([fakeSource({ id: "bazos" }), fakeSource({ id: "sbazar" })]);
        h.script.push(read("complete", [raw("1", "PS5 Pro", 30000)]));
        expect((await h.attempt({ sources: ["bazos"] })).status).toBe("finished");

        h.script.push(read("complete", [raw("1", "PS5 Pro", 30000)]), read("complete", []));
        expect((await h.attempt({ maxAgeMinutes: 10 })).status).toBe("finished");
        expect((await h.attempt({ maxAgeMinutes: 10 })).status).toBe("fresh");
        expect((await h.attempt({ sources: ["bazos"], maxAgeMinutes: 10 })).status).toBe("fresh");
    });
});

describe("brief", () => {
    test("stdout stays under maxBytes, names every key it references, and acks only what it showed", async () => {
        const h = harness([fakeSource({ id: "bazos" })]);
        const seed = [raw("s", "PS5 Slim", 9000)];
        h.script.push(read("complete", seed));
        await h.run();
        const many = Array.from({ length: 150 }, (_, i) =>
            raw(`n${i}`, `PlayStation 5 Pro digital edition number ${i}`, 30000 + i, {
                description: "Prodam konzoli, plne funkcni, zaruka. ".repeat(20),
                descriptionComplete: true,
            })
        );
        h.script.push(read("complete", [...seed, ...many]));
        await h.run();

        const { brief, full, bytes } = buildBrief({
            sql: h.db.raw,
            profileId: "ps5",
            profile: PROFILE,
            targets: ["ps5_pro"],
            window: { mode: "cursor", name: "monitor-ps5" },
            sources: ["bazos"],
            maxBytes: 12_000,
            now: new Date(),
        });
        expect(bytes).toBeLessThanOrEqual(12_000);
        expect(Buffer.byteLength(SafeJSON.stringify(brief, { strict: true }))).toBe(bytes);
        expect(brief.truncated.changes).toBeGreaterThan(0);
        expect(full).toBeNull();

        for (const key of [
            ...brief.changes.map((c) => c.key),
            ...brief.needsVerdict.map((n) => n.key),
            ...brief.watch,
        ]) {
            expect(brief.listings[key]).toBeDefined();
        }

        const shownMaxId = Math.max(
            ...h.db.raw
                .query<{ id: number }, []>(
                    "SELECT e.id FROM events e JOIN listings l ON l.id = e.listing_id WHERE e.kind = 'created'"
                )
                .all()
                .filter((_, i) => i < brief.changes.length)
                .map((r) => r.id)
        );
        expect(brief.next.ackEventId).toBe(shownMaxId);
        expect(brief.next.ack).toContain("cursor ack monitor-ps5 --event");
        expect(brief.coverage.bazos.removalsKnown).toBe("yes");
    });
});

describe("refused rows", () => {
    test("a known listing a complete read refused stays active, one that is really absent is missing", async () => {
        const source = fakeSource({ id: "bazos", lifecycle: "stock" });
        // One row of three is under the row-share guard, which would turn the read partial.
        const h = harness([source], testConfig([source], { run: { minRowsShare: 0 } }));
        h.script.push(
            read("complete", [raw("1", "PS5 Pro", 30000), raw("2", "PS5 Pro", 30000), raw("3", "PS5 Slim", 9000)])
        );
        await h.run();
        const refusing: ReadPlan = (input) => ({
            ...read("complete", [raw("1", "PS5 Pro", 30000)])(input),
            refusedIds: ["2", "not-known"],
        });
        h.script.push(refusing);
        await h.run();
        h.script.push(refusing);
        await h.run();
        expect(listing(h.db, "bazos", "2").state).toBe("active");
        expect(listing(h.db, "bazos", "2").absent_reads).toBe(0);
        expect(listing(h.db, "bazos", "3").state).toBe("gone");
    });
});

describe("source health", () => {
    test("three failed runs send one health message, more failures send none, recovery sends one", async () => {
        const h = harness([fakeSource({ id: "bazos" })]);
        h.script.push(read("complete", [raw("1", "PS5 Pro", 30000)]));
        await h.run({ notify: true });
        const before = h.sent.length;

        for (let i = 0; i < 5; i++) {
            h.script.push(read("blocked", []));
            await h.run({ notify: true });
            expect(h.sent.length - before).toBe(i >= 2 ? 1 : 0);
        }

        h.script.push(read("complete", [raw("1", "PS5 Pro", 30000)]));
        await h.run({ notify: true });
        expect(h.sent.length - before).toBe(2);
    });

    test("a --no-notify run that succeeds still ends a failure streak", async () => {
        const h = harness([fakeSource({ id: "bazos" })]);
        h.script.push(read("complete", [raw("1", "PS5 Pro", 30000)]));
        await h.run({ notify: true });
        const before = h.sent.length;
        h.script.push(read("blocked", []));
        await h.run({ notify: true });
        h.script.push(read("complete", [raw("1", "PS5 Pro", 30000)]));
        await h.run({ notify: false });

        for (let i = 0; i < 3; i++) {
            h.script.push(read("blocked", []));
            await h.run({ notify: true });
            expect(h.sent.length - before).toBe(i >= 2 ? 1 : 0);
        }
    });

    test("a replay sends nothing and keeps the outage when the caller leaves notify unset", async () => {
        const h = harness([fakeSource({ id: "bazos" })]);
        h.script.push(read("complete", [raw("1", "PS5 Pro", 30000)]));
        const first = await h.run({ notify: true });
        const before = h.sent.length;

        for (let i = 0; i < 3; i++) {
            h.script.push(read("blocked", []));
            await h.run({ notify: true });
        }

        expect(h.sent.length - before).toBe(1);
        const path = h.db.raw
            .query<{ snapshot_path: string | null }, [number]>("SELECT snapshot_path FROM runs WHERE id = ?")
            .get(first)?.snapshot_path;
        await h.run({ replay: readSnapshot(path ?? "") });
        expect(h.sent.length - before).toBe(1);
    });
});

describe("prune plan", () => {
    const now = new Date("2026-12-31T12:00:00.000Z");
    const file = (runId: number, startedAt: string) => ({ runId, startedAt, path: `/x/run-${runId}.json.zst` });

    test("keeps all recent snapshots, the first of each older day, and drops the rest", () => {
        const plan = planPrune({
            now,
            keepAllDays: 14,
            keepDailyDays: 365,
            files: [
                file(1, "2025-01-01T08:00:00.000Z"),
                file(2, "2026-12-01T08:00:00.000Z"),
                file(3, "2026-12-01T08:15:00.000Z"),
                file(4, "2026-12-30T08:00:00.000Z"),
                file(5, "2026-12-30T08:15:00.000Z"),
                file(6, "not a date"),
            ],
        });
        expect(plan.keep.map((f) => f.runId)).toEqual([2, 4, 5, 6]);
        expect(plan.remove.map((f) => f.runId)).toEqual([1, 3]);
    });
});
