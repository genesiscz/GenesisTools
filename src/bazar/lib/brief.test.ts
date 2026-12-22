import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BriefBudgetError, briefFilePath, buildBrief, medianOf } from "@app/bazar/lib/brief";
import { PROFILES } from "@app/bazar/lib/profiles/index";
import { openBazarDb, type Sql } from "@app/bazar/lib/store/db";
import { SafeJSON } from "@genesiscz/utils/json";

describe("brief helpers", () => {
    test("medianOf takes the middle value, or the mean of the two middle values", () => {
        expect(medianOf([10_000, 20_000])).toBe(15_000);
        expect(medianOf([1, 2, 9])).toBe(2);
        expect(medianOf([7])).toBe(7);
    });

    test("briefFilePath keeps a cursor name with a slash or dots inside the profile folder", () => {
        const path = briefFilePath({ profile: "ps5", headRunId: 3, label: "../../evil/x", root: "/briefs" });
        expect(path).toBe("/briefs/ps5/run-3...%2F..%2Fevil%2Fx.json");
    });
});

describe("buildBrief", () => {
    const profile = Object.values(PROFILES)[0];
    const at = "2026-12-01T10:00:00.000Z";

    function seedRun(sql: Sql): void {
        sql.query(
            "INSERT INTO runs (id, started_at, finished_at, trigger, tool_version) VALUES (1, ?, ?, 'manual', '1')"
        ).run(at, at);
    }

    /** One active listing with an exact price and a ladder class; verdictFlags adds a verdict with those flags. */
    function seedListing(
        sql: Sql,
        input: { id: number; czk: number; cls: string; flags?: string[]; verdictFlags?: string[]; title?: string }
    ): void {
        sql.query(
            `INSERT INTO listings (id, source, source_id, url, title, price_kind, price_czk, availability, condition,
                 content_hash, first_seen_run, first_seen_at, last_seen_run, last_seen_at)
             VALUES (?, 'bazos', ?, 'https://example.com/x', ?, 'exact', ?, 'available', 'used', 'h', 1, ?, 1, ?)`
        ).run(input.id, String(input.id), input.title ?? `Listing ${input.id}`, input.czk, at, at);
        sql.query(
            `INSERT INTO classifications (listing_id, profile, ladder_version, input_hash, class, confidence, rule_id,
                 evidence_json, flags_json, classified_at) VALUES (?, 'ps5', 1, 'hash', ?, 0.9, 'r', '[]', ?, ?)`
        ).run(input.id, input.cls, SafeJSON.stringify(input.flags ?? [], { strict: true }), at);

        if (input.verdictFlags) {
            sql.query(
                `INSERT INTO verdicts (listing_id, profile, class, flags_json, author, input_hash, at)
                 VALUES (?, 'ps5', ?, ?, 'agent:test', 'hash', ?)`
            ).run(input.id, input.cls, SafeJSON.stringify(input.verdictFlags, { strict: true }), at);
        }
    }

    test("refuses a budget the smallest brief cannot fit, and builds no full brief without save", () => {
        const db = openBazarDb({ path: ":memory:" });

        try {
            const input = {
                sql: db.raw,
                profileId: "ps5",
                profile,
                targets: [],
                window: { mode: "cursor", name: "monitor" } as const,
                sources: ["bazos"],
                now: new Date(),
            };
            expect(() => buildBrief({ ...input, maxBytes: 100 })).toThrow(BriefBudgetError);

            const { brief, full, bytes } = buildBrief({ ...input, maxBytes: 48_000, db: "/scratch/bazar.db" });
            expect(full).toBeNull();
            expect(bytes + 1).toBeLessThanOrEqual(48_000);
            expect(brief.eventsCapped).toBe(false);
            expect(brief.next.verdict).toContain("--db /scratch/bazar.db");
        } finally {
            db.close();
        }
    });

    test("two saved windows with one head keep two brief files", () => {
        const db = openBazarDb({ path: ":memory:" });
        const briefRoot = mkdtempSync(join(tmpdir(), "bazar-briefs-"));

        try {
            seedRun(db.raw);
            db.raw
                .query(
                    "INSERT INTO runs (id, started_at, finished_at, trigger, tool_version) VALUES (2, ?, ?, 'manual', '1')"
                )
                .run(at, at);
            const input = { sql: db.raw, profileId: "ps5", profile, targets: [], sources: ["bazos"], now: new Date() };
            const one = buildBrief({ ...input, window: { mode: "runs", n: 1 }, save: true, briefRoot });
            const two = buildBrief({ ...input, window: { mode: "runs", n: 2 }, save: true, briefRoot });
            expect(one.brief.briefPath).not.toBe(two.brief.briefPath);
        } finally {
            db.close();
            rmSync(briefRoot, { recursive: true, force: true });
        }
    });

    test("computes ask statistics in SQL and keeps a deposit flagged by the ladder or a verdict out", () => {
        const db = openBazarDb({ path: ":memory:" });

        try {
            seedRun(db.raw);
            seedListing(db.raw, { id: 1, czk: 10_000, cls: "ps5_pro" });
            seedListing(db.raw, { id: 2, czk: 20_000, cls: "ps5_pro", verdictFlags: [] });
            seedListing(db.raw, { id: 3, czk: 30_000, cls: "ps5_pro" });
            seedListing(db.raw, { id: 4, czk: 40_000, cls: "ps5_pro" });
            // The ladder saw a deposit; the verdict kept the class and named no flag. The listing still shows the flag.
            seedListing(db.raw, { id: 5, czk: 1000, cls: "ps5_pro", flags: ["deposit_price"], verdictFlags: [] });
            seedListing(db.raw, { id: 6, czk: 500, cls: "ps5_pro", verdictFlags: ["deposit_price"] });
            const { brief } = buildBrief({
                sql: db.raw,
                profileId: "ps5",
                profile,
                targets: ["ps5_pro", "ps5_slim"],
                window: { mode: "runs", n: 1 },
                sources: ["bazos"],
                now: new Date(),
            });
            expect(brief.summary.askCzk).toEqual({ ps5_pro: { count: 4, min: 10_000, median: 25_000 } });
        } finally {
            db.close();
        }
    });

    test("a cursor brief that cannot show one change says the cursor cannot move and how to read the events", () => {
        const db = openBazarDb({ path: ":memory:" });

        try {
            seedRun(db.raw);
            seedListing(db.raw, { id: 1, czk: 10_000, cls: "ps5_pro", title: "x".repeat(4000) });
            db.raw.query("INSERT INTO events (run_id, at, listing_id, kind) VALUES (1, ?, 1, 'created')").run(at);
            const input = {
                sql: db.raw,
                profileId: "ps5",
                profile,
                targets: [],
                window: { mode: "cursor", name: "monitor" } as const,
                sources: ["bazos"],
                now: new Date(),
            };
            const roomy = buildBrief({ ...input, maxBytes: 48_000 });
            expect(roomy.brief.changes).toHaveLength(1);
            expect(roomy.brief.next.ack).not.toBeNull();

            const { brief } = buildBrief({ ...input, maxBytes: roomy.bytes - 2000 });
            expect(brief.changes).toHaveLength(0);
            expect(brief.next.ack).toBeNull();
            expect(brief.agentInstructions?.severity).toBe("warning");
            expect(brief.agentInstructions?.text).toContain("the cursor cannot move");
            expect(brief.agentInstructions?.text).toContain("bazar changes --profile ps5 --cursor monitor");
        } finally {
            db.close();
        }
    });
});
