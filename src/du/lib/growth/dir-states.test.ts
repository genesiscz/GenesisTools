import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
    appendFileSync,
    mkdirSync,
    mkdtempSync,
    realpathSync,
    renameSync,
    rmSync,
    truncateSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listBigFiles } from "../engine";
import { buildIndex, statePathFor } from "../index/build";
import { dirStatesCovering } from "./dir-states";
import { FULL_WALK_OVERDUE_MS } from "./quiet";
import type { GrowthRoot } from "./roots";

const KB = 1024;
const FLOOR = 100 * KB;
const DAYS_AGO = new Date(Date.now() - 3 * 24 * 3_600_000);

function oldFile(path: string, bytes: number): void {
    writeFileSync(path, Buffer.alloc(bytes, 7));
    utimesSync(path, DAYS_AGO, DAYS_AGO);
}

describe.if(process.platform === "darwin")("a listing that skips what a growth walk recorded", () => {
    let base: string;
    let tree: string;
    let root: GrowthRoot;

    beforeEach(async () => {
        base = realpathSync(mkdtempSync(join(tmpdir(), "du-dir-states-")));
        tree = join(base, "tree");
        root = { path: tree, db: join(base, "tree.db") };

        for (const dir of ["small/deep", "big", "repo/.git", "move/me"]) {
            mkdirSync(join(tree, dir), { recursive: true });
        }

        for (const path of ["small/1", "small/deep/2", "repo/3", "move/me/4"]) {
            oldFile(join(tree, path), 40 * KB);
        }

        oldFile(join(tree, "big/lib.js"), 200 * KB);
        oldFile(join(tree, "repo/.git/pack"), 300 * KB);
        await refresh();
    });

    afterEach(() => {
        rmSync(base, { recursive: true, force: true });
    });

    const refresh = (excludes?: string[]) =>
        buildIndex({ db: root.db, root: tree, minDirBytes: 0, minFreeBytes: 0, excludes, incremental: { full: true } });

    async function both(roots = [tree]) {
        const dirStates = await dirStatesCovering(roots, { roots: [root] });
        const bounds = { roots, minBytes: FLOOR, pruneNames: [".git"] };
        return { full: await listBigFiles(bounds), cheap: await listBigFiles({ ...bounds, dirStates }) };
    }

    it("finds the same files, counts the same tree, and lists only the folder that can hold one", async () => {
        const { full, cheap } = await both();

        expect(cheap.files).toEqual(full.files);
        expect(cheap.files.map((file) => file.path)).toEqual([join(tree, "big/lib.js")]);
        expect([cheap.filesListed, cheap.dirs]).toEqual([full.filesListed, full.dirs]);
        // Every folder but `big`; `.git` is pruned in both walks.
        expect(cheap).toMatchObject({ dirsReused: full.dirs - 1, dirStates: ["used"] });
        expect(full).toMatchObject({ dirsReused: 0, dirStates: [] });
    });

    it("sees every change that moves a folder's change time, and new sizes in a folder it lists anyway", async () => {
        oldFile(join(tree, "small/deep/new"), 150 * KB);
        mkdirSync(join(tree, "small/fresh/nested"), { recursive: true });
        oldFile(join(tree, "small/fresh/nested/file"), 160 * KB);
        oldFile(join(tree, "move/me/late"), 170 * KB);
        renameSync(join(tree, "move/me"), join(tree, "repo/moved"));
        truncateSync(join(tree, "big/lib.js"), 250 * KB);

        const { full, cheap } = await both();

        expect(cheap.files).toEqual(full.files);
        expect(cheap.files).toHaveLength(4);
        expect(cheap.dirsReused).toBeGreaterThan(0);
    });

    it("starts from any folder inside the recorded tree", async () => {
        const { full, cheap } = await both([join(tree, "small"), join(tree, "big")]);

        expect(cheap.files).toEqual(full.files);
        expect(cheap.dirsReused).toBe(2);
    });

    it("misses only a small old file that grew in place, until the next full walk", async () => {
        appendFileSync(join(tree, "small/1"), Buffer.alloc(100 * KB, 1));
        const grown = join(tree, "small/1");

        const before = await both();
        expect(before.full.files.map((file) => file.path)).toContain(grown);
        expect(before.cheap.files.map((file) => file.path)).not.toContain(grown);

        await refresh();
        const after = await both();
        expect(after.cheap.files).toEqual(after.full.files);
    });

    it("lists everything when the state cannot be trusted", async () => {
        const listing = async () => (await both()).cheap;

        await refresh([join(tree, "big")]);
        expect(await listing()).toMatchObject({
            dirsReused: 0,
            dirStates: ["other-options"],
            files: [{ size: 200 * KB }],
        });

        writeFileSync(statePathFor(root.db), "not a state file");
        expect(await listing()).toMatchObject({ dirsReused: 0, dirStates: ["damaged"], files: [{ size: 200 * KB }] });
    });

    it("offers a state only for a root that covers the folders and had a full walk lately", async () => {
        const state = statePathFor(root.db);
        const later = Date.now() + FULL_WALK_OVERDUE_MS + 1;

        expect(await dirStatesCovering([join(tree, "small")], { roots: [root] })).toEqual([state]);
        expect(await dirStatesCovering([`${tree}-other`], { roots: [root] })).toEqual([]);
        expect(await dirStatesCovering([tree], { roots: [root], now: later })).toEqual([]);
        expect(await dirStatesCovering([tree], { roots: [{ path: tree, db: join(base, "none.db") }] })).toEqual([]);

        writeFileSync(root.db, "not a database");
        expect(await dirStatesCovering([tree], { roots: [root] })).toEqual([]);
    });

    it("refuses a state together with names that are listed whatever their size", async () => {
        const dirStates = [statePathFor(root.db)];
        await expect(
            listBigFiles({ roots: [tree], minBytes: FLOOR, keepPrefixes: [".cold-"], dirStates })
        ).rejects.toThrow("exited with 2");
    });
});
