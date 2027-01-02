import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
    appendFileSync,
    closeSync,
    constants,
    copyFileSync,
    existsSync,
    fsyncSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    truncateSync,
    utimesSync,
    writeFileSync,
    writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listBigFiles } from "../engine";
import { buildIndex, statePathFor } from "../index/build";
import { updateIndex } from "../index/update";
import { runIndexWalk, type WalkOptions } from "../index/walk";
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

    it("reads the private size again when a clone is rewritten in place", async () => {
        const original = join(tree, "big/disk.img");
        oldFile(original, 2048 * KB);
        copyFileSync(original, join(tree, "small/disk.clone"), constants.COPYFILE_FICLONE_FORCE);
        await refresh();
        const walk = (incremental: object) =>
            buildIndex({ db: root.db, root: tree, minDirBytes: 0, minFreeBytes: 0, incremental });
        const privateOfBig = () => {
            const db = new Database(root.db, { readonly: true });

            try {
                return db
                    .query<{ private_bytes: number }, []>("SELECT private_bytes FROM dirs WHERE name = 'big'")
                    .get()?.private_bytes;
            } finally {
                db.close();
            }
        };
        const shared = privateOfBig() ?? 0;

        // Same file, same size: no folder's change time moves, and its bytes are now its own.
        const handle = openSync(original, "r+");
        writeSync(handle, Buffer.alloc(2048 * KB, 3), 0, 2048 * KB, 0);
        fsyncSync(handle);
        closeSync(handle);
        await walk({});
        const relisted = privateOfBig();
        await walk({ full: true });

        expect(relisted).toBe(privateOfBig() as number);
        expect(relisted).toBeGreaterThan(shared + 1024 * KB);
    });

    it("refuses a state whose record has lost its parent", async () => {
        const path = statePathFor(root.db);
        const state = readFileSync(path);
        // The header is 48 bytes, a record 56, and its parent sits 44 bytes in. The second record is a child.
        state.writeInt32LE(-1, 48 + 56 + 44);
        writeFileSync(path, state);

        expect((await both()).cheap).toMatchObject({ dirsReused: 0, dirStates: ["damaged"] });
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

    it("drops the folder state when an update re-walks a folder, so the next build lists everything", async () => {
        oldFile(join(tree, "small/added"), 40 * KB);

        await updateIndex({ db: root.db, paths: [join(tree, "small")], minFreeBytes: 0 });

        expect(existsSync(statePathFor(root.db))).toBe(false);
    });

    const walk = (extra: Partial<WalkOptions>) =>
        runIndexWalk({
            root: tree,
            minDirBytes: 0,
            bigFileFloor: 1024 * KB * KB,
            bigFileLimit: 100,
            private: true,
            excludes: [],
            includeCloud: false,
            ...extra,
        });

    it("reports big files of a folder its state could stand in for when this walk asks for smaller ones", async () => {
        oldFile(join(tree, "repo/wide"), 150 * KB);
        const state = join(base, "floor.state");
        await walk({ stateOut: state });

        const again = await walk({ stateIn: state, bigFileFloor: FLOOR });

        expect(again.end.state).toBe("used");
        expect(again.big.map((file) => file.p).sort()).toEqual(
            ["big/lib.js", "repo/.git/pack", "repo/wide"].map((path) => join(tree, path))
        );
    });

    it("neither takes nor writes a folder state in a region walk, which skips the kept folders", async () => {
        const keep = join(base, "keep");
        writeFileSync(keep, "");
        const state = join(base, "region.state");

        const region = await walk({ keepFile: keep, stateIn: statePathFor(root.db), stateOut: state });

        expect(region.end).toMatchObject({ state: "region", state_saved: 0, reused: 0 });
        expect(existsSync(state)).toBe(false);
    });

    it("does not carry the private size of a folder whose listing failed into the next walk", async () => {
        const shared = join(tree, "shared");
        mkdirSync(shared);
        oldFile(join(shared, "one"), 400 * KB);
        copyFileSync(join(shared, "one"), join(shared, "two"), constants.COPYFILE_FICLONE_FORCE);
        utimesSync(join(shared, "two"), DAYS_AGO, DAYS_AGO);
        const state = join(base, "eio.state");
        const privateOf = (output: Awaited<ReturnType<typeof walk>>) =>
            output.nodes.find((node) => node.n === "shared")?.v;
        const truth = privateOf(await walk({}));

        await walk({ stateOut: state, env: { CLONESIZE_TEST_EIO_DIR: shared } });
        const again = await walk({ stateIn: state, stateOut: join(base, "eio.next") });

        expect(privateOf(again)).toBe(truth);
    });
});
