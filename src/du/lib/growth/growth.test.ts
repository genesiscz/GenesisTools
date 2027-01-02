import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
    appendFileSync,
    constants,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    truncateSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@genesiscz/utils/storage";
import { Command } from "commander";
import { buildIndex, statePathFor } from "../index/build";
import { openIndexDbForRead } from "../index/db";
import { diffIndex } from "../index/diff";
import { growthLines, registerGrowthCommands } from "./commands";
import { rankBytes, readGrowth, refreshRoots } from "./growth";
import {
    combinedAges,
    decideQuietRun,
    FULL_WALK_EVERY_MS,
    FULL_WALK_OVERDUE_MS,
    OVERDUE_MS,
    PRESENT_INTERVAL_MS,
    planRefresh,
    quietLoad,
} from "./quiet";
import { changeGrowthRoots, type GrowthRoot, growthRoots, rootDbPath } from "./roots";

const KB = 1024;
const MB = 1024 * KB;
const HOUR = 3_600_000;
const DAY_AGO = new Date(Date.now() - 3 * 24 * HOUR);

/** A file as an earlier day left it: a folder with a fresh file is listed every time and would prove nothing here. */
function oldFile(path: string, bytes: number): void {
    writeFileSync(path, Buffer.alloc(bytes, 7));
    utimesSync(path, DAY_AGO, DAY_AGO);
}

interface StoredRow {
    id: number;
    parent_id: number;
    name: string;
    alloc_bytes: number;
    logical_bytes: number;
    private_bytes: number;
    files: number;
    dirs: number;
    max_file_bytes: number;
    newest_mtime_s: number;
    dir_mtime_ms: number;
}

/** Every live folder of an index by path, without what two databases may number differently. */
function storedTree(db: string): Record<string, Omit<StoredRow, "id" | "parent_id" | "name">> {
    const handle = openIndexDbForRead(db);

    try {
        const rows = handle
            .query<StoredRow, []>(
                `SELECT id, parent_id, name, alloc_bytes, logical_bytes, private_bytes, files, dirs, max_file_bytes,
                 newest_mtime_s, dir_mtime_ms FROM dirs WHERE (flags & 16) = 0 ORDER BY id`
            )
            .all();
        const byId = new Map(rows.map((row) => [row.id, row]));
        const pathOf = (row: StoredRow): string => {
            const parent = byId.get(row.parent_id);
            return parent ? join(pathOf(parent), row.name) : row.name;
        };
        return Object.fromEntries(
            rows.map((row) => {
                const { id: _id, parent_id: _parent, name: _name, ...sums } = row;
                return [pathOf(row), sums];
            })
        );
    } finally {
        handle.close();
    }
}

describe("decideQuietRun", () => {
    const quiet = { away: true, loadPerCore: 0.3, snapshotAgeMs: 2 * HOUR, fullWalkAgeMs: 24 * HOUR, unwalked: false };

    it("takes the cheap snapshot in a quiet moment and the weekly full walk only when nobody is there", () => {
        expect(decideQuietRun(quiet)).toMatchObject({ run: true, full: false });
        expect(decideQuietRun({ ...quiet, fullWalkAgeMs: FULL_WALK_EVERY_MS })).toMatchObject({
            run: true,
            full: true,
        });
        expect(
            decideQuietRun({
                ...quiet,
                away: false,
                snapshotAgeMs: PRESENT_INTERVAL_MS,
                fullWalkAgeMs: FULL_WALK_EVERY_MS,
            })
        ).toMatchObject({ run: true, full: false });
    });

    it("counts the load of 5 minutes for each core, because a compile of one minute is no busy Mac", () => {
        expect(quietLoad({ one: 160, five: 24, fifteen: 8, cores: 16, perCore: 10 })).toBe(1.5);
    });

    it("leaves someone at work alone while the last snapshot is fresh, and a busy Mac until it is a day old", () => {
        expect(decideQuietRun({ ...quiet, away: false })).toMatchObject({ run: false });
        const due = { ...quiet, away: false, snapshotAgeMs: PRESENT_INTERVAL_MS };
        expect(decideQuietRun(due)).toMatchObject({ run: true, full: false });
        expect(decideQuietRun({ ...due, loadPerCore: 1.5 })).toMatchObject({ run: false });
        expect(decideQuietRun({ ...due, loadPerCore: 1.5, snapshotAgeMs: OVERDUE_MS })).toMatchObject({
            run: true,
            full: false,
        });
    });

    it("works behind busy agents when nobody is there, up to a limit", () => {
        const weekly = { ...quiet, fullWalkAgeMs: FULL_WALK_EVERY_MS };
        expect(decideQuietRun({ ...quiet, loadPerCore: 3.1 })).toMatchObject({ run: true, full: false });
        expect(decideQuietRun({ ...weekly, loadPerCore: 3.1 })).toMatchObject({ run: true, full: true });
        expect(decideQuietRun({ ...weekly, loadPerCore: 4.1 })).toMatchObject({ run: false });
    });

    it("never starts the first full walk in front of the user or on a busy Mac", () => {
        const first = { ...quiet, snapshotAgeMs: null, fullWalkAgeMs: null, unwalked: true };
        expect(decideQuietRun(first)).toMatchObject({ run: true, full: true });
        expect(decideQuietRun({ ...first, away: false })).toMatchObject({ run: false });
        expect(decideQuietRun({ ...first, loadPerCore: 5 })).toMatchObject({ run: false });
    });

    it("stops waiting for an empty chair after three weeks", () => {
        expect(decideQuietRun({ ...quiet, away: false, fullWalkAgeMs: FULL_WALK_OVERDUE_MS })).toMatchObject({
            run: true,
            full: true,
        });
    });
});

describe("growth roots", () => {
    it("start from the defaults, keep a change, and give every root a database of its own", async () => {
        const storage = new Storage("du-growth-roots-test");
        const extra = realpathSync(mkdtempSync(join(tmpdir(), "growth-root-")));
        const before = await growthRoots(storage);
        // The test folder sits in the temp folder, which is a default root itself.
        const covering = before.map((root) => root.path).filter((path) => extra.startsWith(`${path}/`));
        const kept = before.map((root) => root.path).filter((path) => !covering.includes(path));
        const added = await changeGrowthRoots({ add: [extra], remove: covering }, storage);

        expect(added.map((root) => root.path)).toEqual([...kept, extra]);
        expect(new Set(added.map((root) => root.db)).size).toBe(added.length);
        expect((await changeGrowthRoots({ remove: [extra] }, storage)).map((root) => root.path)).toEqual(kept);
        rmSync(extra, { recursive: true });
    });
});

describe.if(process.platform === "darwin")("an incremental index", () => {
    let base: string;
    let tree: string;
    let work: string;

    beforeAll(() => {
        base = realpathSync(mkdtempSync(join(tmpdir(), "du-growth-")));
    });

    afterAll(() => {
        rmSync(base, { recursive: true, force: true });
    });

    function fresh(name: string): void {
        tree = join(base, name);
        work = join(base, `${name}-db`);
        mkdirSync(work, { recursive: true });

        for (const dir of ["a/deep/er", "b", "c/one", "c/two", "logs", "disk"]) {
            mkdirSync(join(tree, dir), { recursive: true });
        }

        for (const path of ["a/1", "a/deep/2", "a/deep/er/3", "b/4", "c/one/5", "c/two/6"]) {
            oldFile(join(tree, path), 40 * KB);
        }

        writeFileSync(join(tree, "logs/now.log"), "started\n");
        oldFile(join(tree, "disk/image.raw"), 2 * MB);
    }

    const build = (db: string, incremental?: { full?: boolean }) =>
        buildIndex({ db: join(work, db), root: tree, minDirBytes: 0, snapshotFloor: 0, minFreeBytes: 0, incremental });

    it("equals a fresh full index after every kind of change, and lists only what changed", async () => {
        fresh("equal");
        const first = await build("inc.db", {});
        expect(first.incremental).toMatchObject({ used: false, state: "off" });
        const again = await build("inc.db", {});
        // Listed again on purpose: the folder that is written now and the one with a file of 1 MB or more.
        expect(again.incremental).toMatchObject({ used: true, reused_dirs: again.dirs + 1 - 2 });

        oldFile(join(tree, "a/deep/er/new"), 90 * KB);
        rmSync(join(tree, "b/4"));
        renameSync(join(tree, "c/one"), join(tree, "a/moved"));
        mkdirSync(join(tree, "c/two/brand/new"), { recursive: true });
        oldFile(join(tree, "c/two/brand/new/7"), 30 * KB);
        appendFileSync(join(tree, "logs/now.log"), Buffer.alloc(300 * KB, 1));
        truncateSync(join(tree, "disk/image.raw"), 3 * MB);

        const changed = await build("inc.db", {});
        await build("full.db");

        expect(changed.incremental?.used).toBe(true);
        expect(changed.incremental?.reused_dirs).toBeGreaterThan(0);
        expect(storedTree(join(work, "inc.db"))).toEqual(storedTree(join(work, "full.db")));
    });

    it("lists everything when asked, when the state does not fit, and when the last full walk is too old", async () => {
        fresh("full");
        await build("x.db", {});
        expect((await build("x.db", { full: true })).incremental).toMatchObject({ used: false, reused_dirs: 0 });

        const db = join(work, "x.db");
        writeFileSync(statePathFor(db), "not a state file");
        expect((await build("x.db", {})).incremental).toMatchObject({ used: false, state: "damaged" });
        expect((await build("x.db", {})).incremental?.used).toBe(true);
        const options = { db, root: tree, minDirBytes: 0, snapshotFloor: 0, minFreeBytes: 0 };
        expect((await buildIndex({ ...options, private: false, incremental: {} })).incremental).toMatchObject({
            used: false,
            state: "other-options",
        });
        expect((await buildIndex({ ...options, incremental: { maxFullAgeMs: 0 } })).incremental?.used).toBe(false);
    });

    it("leaves no temporary state behind, and writes none for a normal build", async () => {
        fresh("tidy");
        await build("plain.db");
        expect(existsSync(statePathFor(join(work, "plain.db")))).toBe(false);
        await build("inc.db", {});
        expect(readdirSync(work).filter((name) => name.includes(".dirs"))).toEqual(["inc.db.dirs"]);
    });

    it("reports real growth apart from clones, and says when there is nothing to compare", async () => {
        fresh("report");
        const root: GrowthRoot = { path: tree, db: join(work, "g.db") };
        const options = { since: "24h", limit: 20, minDelta: 0 };
        expect(readGrowth([root], options).baseline_only).toEqual([tree]);
        await build("g.db", {});
        expect(growthLines(readGrowth([root], options))[0]).toContain("first snapshot");

        mkdirSync(join(tree, "clones"));
        copyFileSync(join(tree, "disk/image.raw"), join(tree, "clones/image.raw"), constants.COPYFILE_FICLONE_FORCE);
        mkdirSync(join(tree, "real"));
        oldFile(join(tree, "real/video"), 5 * MB);
        await build("g.db", {});

        const report = readGrowth([root], options);
        const row = (name: string) => report.rows.find((entry) => entry.path === join(tree, name));
        expect(row("real")).toMatchObject({
            status: "new",
            private_delta: statSync(join(tree, "real/video")).blocks * 512,
        });
        expect(row("clones")).toMatchObject({ status: "new", private_delta: 0 });
        expect(row("clones")?.delta).toBeGreaterThanOrEqual(2 * MB);
        expect(report.rows[0].path).toBe(join(tree, "real"));
        expect(report.free_before).toBeGreaterThan(0);
        expect(growthLines(report).join("\n")).toContain("+5.2 MB");
    });

    it("compares with the snapshot nearest to --since, and refuses a moment it cannot read", async () => {
        fresh("nearest");
        const root: GrowthRoot = { path: tree, db: join(work, "n.db") };
        const now = Date.now();
        const at = async (hoursAgo: number, bytes: number): Promise<void> => {
            oldFile(join(tree, `b/${hoursAgo}`), bytes);
            await buildIndex({
                db: root.db,
                root: tree,
                minDirBytes: 0,
                snapshotFloor: 0,
                minFreeBytes: 0,
                now: () => now - hoursAgo * HOUR,
            });
        };
        await at(190, MB);
        await at(2, 2 * MB);
        await at(0, 4 * MB);
        const since = (when: string) => readGrowth([root], { since: when, limit: 5, minDelta: 0, now: () => now });

        expect(since("1h").since_ms).toBe(now - 2 * HOUR);
        expect(since("1h").rows[0]).toMatchObject({ path: join(tree, "b"), delta: 4 * MB });
        rmSync(join(tree, "disk"), { recursive: true });
        await buildIndex({
            db: root.db,
            root: tree,
            minDirBytes: 0,
            snapshotFloor: 0,
            minFreeBytes: 0,
            now: () => now,
        });
        expect(since("1h").rows).toContainEqual(
            expect.objectContaining({ path: join(tree, "disk"), status: "shrunk", private_delta: -2 * MB })
        );
        expect(since("7d").since_ms).toBe(now - 190 * HOUR);
        expect(since("7d").rows[0]).toMatchObject({ path: join(tree, "b"), delta: 6 * MB });
        expect(() => since("yesterday-ish")).toThrow("--since takes");
    });

    it("refreshes each root into its own database and keeps the snapshot", async () => {
        fresh("roots");
        const roots = ["a", "c"].map((name) => ({ path: join(tree, name), db: join(work, `${name}.db`) }));
        const results = await refreshRoots(roots);
        expect(results.map((result) => result.root)).toEqual(roots.map((root) => root.path));
        expect(results.every((result) => result.snapshot_id !== null)).toBe(true);
    });

    it("keeps the database paths of two roots apart when their readable names collide", () => {
        expect(rootDbPath("/Volumes/work/a-b")).not.toBe(rootDbPath("/Volumes/work/a/b"));
        expect(rootDbPath("/Volumes/work/a-b")).toMatch(/Volumes-work-a-b-[0-9a-f]{8}\.db$/);
    });

    it("keeps a root that is not connected right now when another one is added", async () => {
        fresh("disconnected");
        const storage = new Storage("du-growth-disconnected");
        const gone = join(work, "unplugged");
        mkdirSync(gone);
        // Not the defaults: one of them is the temp folder, which holds this test.
        await storage.setConfigValue("growthRoots", []);
        await changeGrowthRoots({ add: [gone] }, storage);
        rmSync(gone, { recursive: true });
        await changeGrowthRoots({ add: [tree] }, storage);

        expect(await storage.getConfigValue<string[]>("growthRoots")).toContain(gone);
        expect((await growthRoots(storage)).map((root) => root.path)).not.toContain(gone);
        await changeGrowthRoots({ remove: [gone] }, storage);
        expect(await storage.getConfigValue<string[]>("growthRoots")).not.toContain(gone);
    });

    it("leaves no older walk state behind a build that did not read it", async () => {
        fresh("stale-state");
        const db = join(work, "s.db");
        await build("s.db", {});
        expect(existsSync(statePathFor(db))).toBe(true);
        await build("s.db");
        expect(existsSync(statePathFor(db))).toBe(false);
    });

    it("does not call the real bytes of a folder that shrank below the floor zero", async () => {
        fresh("folded");
        mkdirSync(join(tree, "fold"));
        oldFile(join(tree, "fold/big"), 3 * MB);
        oldFile(join(tree, "fold/small"), MB);
        const db = join(work, "f.db");
        const options = { db, root: tree, minDirBytes: 2 * MB, snapshotFloor: 2 * MB, minFreeBytes: 0 };
        await buildIndex(options);
        rmSync(join(tree, "fold/big"));
        await buildIndex(options);

        const row = diffIndex({ db, from: "1", withPrivate: true, attribute: "all" }).rows.find(
            (entry) => entry.path === join(tree, "fold")
        );
        expect(row).toMatchObject({ status: "shrunk", private_delta: null });
    });

    it("reports a folder whose real bytes changed while its listed bytes did not", async () => {
        fresh("unshared");
        mkdirSync(join(tree, "kept"));
        oldFile(join(tree, "kept/image"), 3 * MB);
        mkdirSync(join(tree, "copy"));
        copyFileSync(join(tree, "kept/image"), join(tree, "copy/image"), constants.COPYFILE_FICLONE_FORCE);
        const db = join(work, "u.db");
        const options = { db, root: tree, minDirBytes: 0, snapshotFloor: 0, minFreeBytes: 0 };
        await buildIndex(options);
        rmSync(join(tree, "copy"), { recursive: true });
        await buildIndex(options);

        const rows = diffIndex({ db, from: "1", withPrivate: true, attribute: "all" }).rows;
        expect(rows.find((entry) => entry.path === join(tree, "kept"))).toMatchObject({
            delta: 0,
            status: "grown",
            private_delta: statSync(join(tree, "kept/image")).blocks * 512,
        });
    });

    it("reads no path for a change below the asked rank, and names a root without real bytes", async () => {
        fresh("rank");
        const root: GrowthRoot = { path: tree, db: join(work, "r.db") };
        await build("r.db", {});
        mkdirSync(join(tree, "large"));
        oldFile(join(tree, "large/video"), 6 * MB);
        mkdirSync(join(tree, "tiny"));
        oldFile(join(tree, "tiny/note"), 64 * KB);
        await build("r.db", {});

        const paths = (minRank: number) =>
            diffIndex({ db: root.db, from: "1", withPrivate: true, attribute: "all", minRank }).rows.map(
                (row) => row.path
            );
        expect(paths(0)).toContain(join(tree, "tiny"));
        expect(paths(MB)).toContain(join(tree, "large"));
        expect(paths(MB)).not.toContain(join(tree, "tiny"));

        const handle = new Database(root.db);
        handle.run("UPDATE snapshot_dirs SET private_bytes = NULL WHERE snapshot_id = 1");
        handle.close();
        const report = readGrowth([root], { since: "24h", limit: 5, minDelta: 0 });
        expect(report.real_unknown_roots).toEqual([tree]);
        expect(report.real_delta).toBeNull();
    });

    it("reads both free-space numbers from the volume of the first root", async () => {
        fresh("volumes");
        const roots = ["a", "c"].map((name) => ({ path: join(tree, name), db: join(work, `${name}-v.db`) }));
        const now = Date.now();
        const at = (index: number, hoursAgo: number) =>
            buildIndex({
                db: roots[index].db,
                root: roots[index].path,
                minDirBytes: 0,
                snapshotFloor: 0,
                minFreeBytes: 0,
                now: () => now - hoursAgo * HOUR,
            });
        await at(0, 1);
        await at(0, 0);
        await at(1, 5);
        await at(1, 0);
        const marked = new Database(roots[1].db);
        marked.run("UPDATE snapshots SET free_bytes = 1");
        marked.close();
        const options = { since: "5h", limit: 5, minDelta: 0, now: () => now };

        expect(readGrowth(roots, { ...options, volumeOf: () => 1 }).free_before).toBe(1);
        expect(
            readGrowth(roots, { ...options, volumeOf: (path) => (path === roots[0].path ? 1 : 2) }).free_before
        ).toBeGreaterThan(1);
    });

    it("never lists a whole root whose walk state went away before its incremental run", async () => {
        fresh("no-state");
        const roots = [{ path: join(tree, "a"), db: join(work, "n.db") }];
        await refreshRoots(roots);
        rmSync(statePathFor(roots[0].db));

        expect(await refreshRoots(roots, { incrementalOnly: true })).toEqual([]);
        expect(await refreshRoots(roots)).toHaveLength(1);
        expect(await refreshRoots(roots, { incrementalOnly: true })).toHaveLength(1);
    });

    it("reads an index from before the snapshot columns, and calls its real bytes unknown", async () => {
        fresh("old-columns");
        const roots = [{ path: join(tree, "a"), db: join(work, "o.db") }];
        await refreshRoots(roots);
        await refreshRoots(roots);
        const old = new Database(roots[0].db);
        old.run("ALTER TABLE snapshots DROP COLUMN free_bytes");
        old.run("ALTER TABLE snapshot_dirs DROP COLUMN private_bytes");
        old.close();

        const report = readGrowth(roots, { since: "1h", limit: 5, minDelta: 0 });
        expect(report).toMatchObject({ free_before: null, real_delta: null, real_unknown_roots: [roots[0].path] });
    });

    it("keeps taking snapshots of the other roots when a new one was never walked", () => {
        const ages = combinedAges([
            { snapshotAgeMs: PRESENT_INTERVAL_MS, fullWalkAgeMs: HOUR },
            { snapshotAgeMs: null, fullWalkAgeMs: null },
        ]);
        expect(ages).toEqual({ snapshotAgeMs: PRESENT_INTERVAL_MS, fullWalkAgeMs: HOUR, unwalked: true });
        const input = { loadPerCore: 0.3, ...ages };

        expect(decideQuietRun({ ...input, away: false })).toMatchObject({ run: true, full: false });
        expect(decideQuietRun({ ...input, away: true })).toMatchObject({ run: true, full: true });
        expect(combinedAges([{ snapshotAgeMs: null, fullWalkAgeMs: null }])).toMatchObject({ fullWalkAgeMs: null });
    });

    it("watches folders only, and none inside another", async () => {
        fresh("overlap");
        const storage = new Storage("du-growth-overlap");
        const file = join(work, "a-file");
        writeFileSync(file, "x");
        await storage.setConfigValue("growthRoots", []);
        await changeGrowthRoots({ add: [join(tree, "a")] }, storage);
        const saved = await storage.getConfigValue<string[]>("growthRoots");

        await expect(changeGrowthRoots({ add: [file] }, storage)).rejects.toThrow("is not a folder");
        await expect(changeGrowthRoots({ add: [tree] }, storage)).rejects.toThrow("overlap");
        expect(await storage.getConfigValue<string[]>("growthRoots")).toEqual(saved ?? []);
        // Replacing one with the other in one command is fine.
        const swapped = await changeGrowthRoots({ add: [tree], remove: [join(tree, "a")] }, storage);
        expect(swapped.map((root) => root.path)).toContain(tree);
    });

    it("refuses --format without a value instead of guessing one", async () => {
        const program = new Command();
        registerGrowthCommands(program);
        const before = process.exitCode;
        await program.parseAsync(["growth", "--no-refresh", "--format"], { from: "user" });
        expect(process.exitCode).toBe(1);
        process.exitCode = before ?? 0;
    });

    it("lists a root without walk state only in a run that may do full walks", () => {
        const candidates = [
            { root: "due", fullWalkAgeMs: FULL_WALK_EVERY_MS, hasState: true },
            { root: "fresh", fullWalkAgeMs: HOUR, hasState: true },
            { root: "lost", fullWalkAgeMs: HOUR, hasState: false },
        ];

        expect(planRefresh(candidates, { full: false })).toEqual({
            full: [],
            incremental: ["due", "fresh"],
            skipped: ["lost"],
        });
        expect(planRefresh(candidates, { full: true })).toEqual({
            full: ["due", "lost"],
            incremental: ["fresh"],
            skipped: [],
        });
    });

    it("ranks a row without private bytes by what du lists", () => {
        expect(rankBytes({ delta: -7, private_delta: null })).toBe(7);
        expect(rankBytes({ delta: 100, private_delta: -3 })).toBe(3);
    });
});
