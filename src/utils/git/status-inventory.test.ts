import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { appendFileSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fakeDriver } from "../fs/watch-driver/fake";
import type { WatchedRoot } from "../fs/watch-driver/types";
import { readHookStatus } from "./hook-status";
import type { StatusEntry } from "./porcelain";
import { collapsePoints, StatusInventory } from "./status-inventory";
import { TestRepo } from "./test-repo";

function shape(entries: readonly StatusEntry[]): string[] {
    return entries.map((entry) => `${entry.kind} ${entry.index}${entry.worktree} ${entry.path}`);
}

/** A seeded pseudo-random sequence, so a failing run repeats. */
function random(seed: number): () => number {
    let state = seed;
    return () => {
        state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fff_ffff;
        return state / 2_147_483_648;
    };
}

describe("collapsePoints", () => {
    it("takes the highest ancestor without a tracked file, or the path itself", () => {
        const tracked = new Set(["src", "src/lib"]);
        expect(
            collapsePoints(["src/lib/a.ts", "new/deep/x.txt", "new/y.txt", "src/fresh/z.ts", "top.txt"], tracked)
        ).toEqual(["new", "src/fresh", "src/lib/a.ts", "top.txt"]);
        expect(collapsePoints(["src\\lib\\b.ts"], tracked)).toEqual(["src\\lib\\b.ts"]);
        expect(collapsePoints(["a/x", "a-b/y", "a/b/c"], new Set())).toEqual(["a", "a-b"]);
    });
});

describe("StatusInventory", () => {
    let repo: TestRepo;
    const driver = fakeDriver();
    let watched: WatchedRoot;

    beforeAll(async () => {
        repo = await TestRepo.create({ prefix: "status-inventory-" });
        await repo.commitMany({
            files: {
                "a.txt": "a\n",
                "b.txt": "b\n",
                "src/c.txt": "c\n",
                "src/deep/d.txt": "d\n",
                ".gitignore": "*.log\n",
            },
            message: "base",
        });
        const opened = await driver.open({ root: repo.dir, gitDir: join(repo.dir, ".git") });

        if (!opened.ok) {
            throw new Error("fake open failed");
        }

        watched = opened.watched;
    });

    afterAll(() => {
        repo.cleanup();
    });

    it("equals the full status after every random step, and a forced loss reseeds", async () => {
        const inventory = new StatusInventory({ root: repo.dir, gitDir: join(repo.dir, ".git"), watched });
        const seeded = await inventory.snapshot({ since: null, fenceMs: 50 });
        expect(seeded.state === "ok" && seeded.source).toBe("seed");
        const next = random(7);
        const files = [
            "a.txt",
            "b.txt",
            "src/c.txt",
            "src/deep/d.txt",
            "literal\\\\name.txt",
            "new.txt",
            "fresh/one.txt",
            "fresh/sub/two.txt",
            "x.log",
        ];
        const touch = (path: string, exists: boolean) => driver.emit(repo.dir, [{ path, exists }]);
        let mark = seeded.state === "ok" ? seeded.clock : null;

        for (let step = 0; step < 40; step++) {
            const file = files[Math.floor(next() * files.length)] ?? "a.txt";
            const absolute = join(repo.dir, file);
            const action = Math.floor(next() * 8);

            if (action <= 2) {
                mkdirSync(dirname(absolute), { recursive: true });
                appendFileSync(absolute, `step ${step}\n`);
                touch(file, true);
            } else if (action === 3) {
                try {
                    unlinkSync(absolute);
                    touch(file, false);
                } catch {
                    // Nothing to delete at this step.
                }
            } else if (action === 4) {
                try {
                    renameSync(absolute, `${absolute}.moved`);
                    touch(file, false);
                    touch(`${file}.moved`, true);
                } catch {
                    // Nothing to rename at this step.
                }
            } else if (action === 5) {
                await repo.git(["add", "-A"]);
            } else if (action === 6) {
                await repo.git(["add", "-A"]);
                await repo.git(["commit", "-q", "--allow-empty", "-m", `step ${step}`]);
            } else {
                appendFileSync(join(repo.dir, ".gitignore"), step % 2 === 0 ? "fresh/sub/\n" : "# note\n");
                touch(".gitignore", true);
            }

            const answer = await inventory.snapshot({ since: mark, fenceMs: 50 });
            const full = readHookStatus(repo.dir);
            expect(answer.state).toBe("ok");

            // A failed reference read must fail the test, not end it early with the later steps unchecked.
            if (answer.state !== "ok" || !full.ok) {
                throw new Error(`step ${step}: ${answer.state} against ${full.ok ? "ok" : full.detail}`);
            }

            expect({ step, entries: shape(answer.entries) }).toEqual({ step, entries: shape(full.value.entries) });
            mark = answer.clock;
        }

        driver.lose(repo.dir, "overflow");
        const lost = await inventory.snapshot({ since: mark, fenceMs: 50 });
        expect(lost.state === "ok" && [lost.source, lost.reseed, lost.changed]).toEqual(["reseed", "overflow", null]);
        expect(inventory.counters().reseeds.overflow).toBe(1);
    });

    it("reports the changes since a known clock, and a hidden change is found by the reconcile and counted as drift", async () => {
        let clock = 0;
        const inventory = new StatusInventory({
            root: repo.dir,
            gitDir: join(repo.dir, ".git"),
            watched,
            now: () => clock,
            reconcileAfterMs: 1_000,
        });
        const first = await inventory.snapshot({ since: null, fenceMs: 50 });
        writeFileSync(join(repo.dir, "seen.txt"), "seen\n");
        driver.emit(repo.dir, [{ path: "seen.txt", exists: true }]);
        const second = await inventory.snapshot({ since: first.state === "ok" ? first.clock : null, fenceMs: 50 });
        expect(second.state === "ok" && second.changed).toEqual([{ path: "seen.txt", exists: true }]);

        writeFileSync(join(repo.dir, "hidden.txt"), "no event\n");
        expect((await inventory.reconcileIfDue()).ran).toBe(false);
        clock = 5_000;
        const reconciled = await inventory.reconcileIfDue();
        expect(reconciled.ran).toBe(true);
        expect(reconciled.drift.map((entry) => entry.path)).toEqual(["hidden.txt"]);
        expect(inventory.counters().drifts).toBe(1);

        const afterRepair = await inventory.snapshot({
            since: second.state === "ok" ? second.clock : null,
            fenceMs: 50,
        });
        expect(afterRepair.state === "ok" && afterRepair.changed).toBeNull();
    });
});

describe("StatusInventory order", () => {
    it("keeps Git's order: changed, then unmerged, untracked, ignored, each by UTF-8 bytes", async () => {
        const repo = await TestRepo.create({ prefix: "status-inventory-order-" });

        try {
            const high = "\u{E000}";
            const astral = "\u{1F600}";
            await repo.commitMany({
                files: {
                    "a.txt": "base\n",
                    [`c${high}.txt`]: "base\n",
                    [`c${astral}.txt`]: "base\n",
                    "m.txt": "base\n",
                    "x.txt": "base\n",
                    "z.txt": "base\n",
                },
                message: "base",
            });
            await repo.checkout("side", { create: true });
            await repo.commitMany({ files: { "m.txt": "side\n", "z.txt": "side\n" }, message: "side" });
            await repo.checkout("-");
            await repo.commitMany({ files: { "m.txt": "main\n", "z.txt": "main\n" }, message: "main" });
            await repo.git(["cherry-pick", "side"], { allowFail: true });

            for (const path of ["a.txt", `c${high}.txt`, `c${astral}.txt`, "x.txt"]) {
                appendFileSync(join(repo.dir, path), "edit\n");
            }

            for (const path of [`u${astral}.txt`, `u${high}.txt`, "b.txt"]) {
                writeFileSync(join(repo.dir, path), "new\n");
            }

            const driver = fakeDriver();
            const opened = await driver.open({ root: repo.dir, gitDir: join(repo.dir, ".git") });

            if (!opened.ok) {
                throw new Error("fake open failed");
            }

            const inventory = new StatusInventory({
                root: repo.dir,
                gitDir: join(repo.dir, ".git"),
                watched: opened.watched,
            });
            const seeded = await inventory.snapshot({ since: null, fenceMs: 50 });
            const full = readHookStatus(repo.dir);
            expect(seeded.state === "ok" && full.ok).toBe(true);

            if (seeded.state !== "ok" || !full.ok) {
                return;
            }

            expect(seeded.entries.map((entry) => `${entry.kind} ${entry.path}`)).toEqual([
                "changed a.txt",
                `changed c${high}.txt`,
                `changed c${astral}.txt`,
                "changed x.txt",
                "unmerged m.txt",
                "unmerged z.txt",
                "untracked b.txt",
                `untracked u${high}.txt`,
                `untracked u${astral}.txt`,
            ]);
            expect(shape(seeded.entries)).toEqual(shape(full.value.entries));
        } finally {
            repo.cleanup();
        }
    });
});
