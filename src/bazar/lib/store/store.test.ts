import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type BazarDb, openBazarDb } from "@app/bazar/lib/store/db";
import { insertEvent } from "@app/bazar/lib/store/events";
import { applyPrune } from "@app/bazar/lib/store/prune";
import { type RunSnapshot, readSnapshot, snapshotPath, writeSnapshot } from "@app/bazar/lib/store/snapshots";
import { SafeJSON } from "@genesiscz/utils/json";

const tmp = mkdtempSync(join(tmpdir(), "bazar-store-"));
const dbs: BazarDb[] = [];

afterAll(() => {
    for (const db of dbs) {
        db.close();
    }

    rmSync(tmp, { recursive: true, force: true });
});

function freshDb(): BazarDb {
    const db = openBazarDb({ path: ":memory:" });
    dbs.push(db);
    db.raw.run(
        "INSERT INTO runs (started_at, trigger, tool_version) VALUES ('2026-10-01T09:00:00Z', 'manual', 'test')"
    );
    return db;
}

function snapshot(runId: number): RunSnapshot {
    return {
        schemaVersion: 1,
        run: { id: runId, startedAt: "2026-10-01T09:00:00.000Z", trigger: "manual", profile: "ps5", toolVersion: "t" },
        reads: [],
    };
}

describe("events", () => {
    test("two reclassifications of one listing in one run both stay; a replay writes neither again", () => {
        const db = freshDb();
        db.raw.run(
            `INSERT INTO listings (source, source_id, url, title, price_kind, availability, condition, content_hash,
                first_seen_run, first_seen_at, last_seen_run, last_seen_at)
             VALUES ('bazos', '1', 'https://example.test/1', 'PS5', 'exact', 'listed', 'used', 'h', 1, 'x', 1, 'x')`
        );
        const step = (to: string) =>
            insertEvent(db.raw, {
                runId: 1,
                at: "x",
                listingId: 1,
                kind: "reclassified",
                profile: "ps5",
                classAtEvent: to,
            });
        expect(step("ps5_slim")).not.toBeNull();
        expect(step("ps5_pro")).not.toBeNull();
        expect(step("ps5_pro")).toBeNull();
    });
});

describe("prune", () => {
    test("deletes only run snapshots under the root and keeps the column of a refused path", () => {
        const db = freshDb();
        const root = join(tmp, "prune-root");
        const inside = snapshotPath({ runId: 1, startedAt: "2026-10-01T09:00:00.000Z", root });
        const outside = join(tmp, "elsewhere", "run-2.json.zst");

        for (const path of [inside, outside]) {
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, "x");
        }

        db.raw.run(
            "INSERT INTO runs (started_at, trigger, tool_version) VALUES ('2026-10-01T09:00:00Z', 'manual', 't')"
        );
        db.raw.run("UPDATE runs SET snapshot_path = ? WHERE id = 1", [inside]);
        db.raw.run("UPDATE runs SET snapshot_path = ? WHERE id = 2", [outside]);
        const files = [
            { runId: 1, startedAt: "2026-10-01T09:00:00.000Z", path: inside },
            { runId: 2, startedAt: "2026-10-01T09:00:00.000Z", path: outside },
        ];
        const result = applyPrune(db.raw, { keep: [], remove: files }, { root });
        expect(result).toEqual({ removed: 1, missing: 0, refused: 1, failed: 0 });
        expect(existsSync(inside)).toBe(false);
        expect(existsSync(outside)).toBe(true);
        const left = db.raw.query<{ id: number }, []>("SELECT id FROM runs WHERE snapshot_path IS NOT NULL").all();
        expect(left.map((r) => r.id)).toEqual([2]);
    });
});

describe("snapshots", () => {
    test("a written snapshot reads back and leaves no partial file", () => {
        const root = join(tmp, "snap-root");
        const path = writeSnapshot(snapshot(7), { root });
        expect(readSnapshot(path).run.id).toBe(7);
        expect(readdirSync(dirname(path))).toEqual(["run-7.json.zst"]);
    });

    test("a malformed run or read fails at load", () => {
        const bad = [
            { schemaVersion: 1, run: null, reads: [] },
            { ...snapshot(1), reads: [null] },
            { ...snapshot(1), reads: [{ source: "bazos", listings: [{ title: 1 }] }] },
        ];

        for (const [i, value] of bad.entries()) {
            const path = join(tmp, `bad-${i}.json`);
            writeFileSync(path, SafeJSON.stringify(value));
            expect(() => readSnapshot(path)).toThrow("is not a bazar run snapshot");
        }
    });
});
