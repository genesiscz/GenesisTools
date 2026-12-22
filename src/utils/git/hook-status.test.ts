import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { appendFileSync, mkdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hookStatusArgs, readHookStatus, readHookStatusAsync, runGitSync, worktreeGitDir } from "./hook-status";
import { admitWorktree, indexHash, readNarrowStatus } from "./narrow-status";
import type { StatusEntry } from "./porcelain";
import { TestRepo } from "./test-repo";

function shape(entries: readonly StatusEntry[]): string[] {
    return entries.map((entry) => `${entry.kind} ${entry.index}${entry.worktree} ${entry.path}`);
}

describe("hook status reads", () => {
    let repo: TestRepo;

    beforeAll(async () => {
        repo = await TestRepo.create({ prefix: "hook-status-" });
        writeFileSync(join(repo.dir, ".gitignore"), "ignored/\n");
        mkdirSync(join(repo.dir, "ignored"), { recursive: true });
        writeFileSync(join(repo.dir, "ignored", "kept.txt"), "kept\n");
        await repo.commitMany({
            files: { "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n", "touch.txt": "t\n" },
            message: "base",
        });
        await repo.git(["add", "-f", ".gitignore", "ignored/kept.txt"]);
        await repo.git(["commit", "-m", "ignored folder"]);
    });

    afterAll(() => {
        repo.cleanup();
    });

    it("builds one argument list with pathspecs after --", () => {
        expect(hookStatusArgs({ trackedOnly: true, pathspecs: ["x"] })).toEqual([
            "--no-optional-locks",
            "-c",
            "core.preloadIndex=false",
            "status",
            "--porcelain=v2",
            "-z",
            "--branch",
            "--no-renames",
            "--no-ahead-behind",
            "--untracked-files=no",
            "--",
            "x",
        ]);
    });

    it("a status read never writes the index, also when a file has a new mtime and the same content", async () => {
        const index = join(repo.dir, ".git", "index");
        const stamp = () => {
            const stat = statSync(index, { bigint: true });
            return `${stat.mtimeNs} ${stat.size}`;
        };
        utimesSync(join(repo.dir, "c.txt"), new Date(), new Date(Date.now() - 60_000));
        const before = stamp();

        expect(readHookStatus(repo.dir).ok).toBe(true);
        expect(stamp()).toBe(before);
        expect((await readHookStatusAsync(repo.dir)).ok).toBe(true);
        expect(stamp()).toBe(before);
    });

    it("finds the admin folder without git", () => {
        expect(worktreeGitDir(repo.dir)).toBe(join(repo.dir, ".git"));
        expect(worktreeGitDir(join(repo.dir, "ignored"))).toBeNull();
    });

    it("a narrow read equals the full status, and admission refuses a staged file", async () => {
        const gitDir = worktreeGitDir(repo.dir) ?? "";
        const clean = admitWorktree(repo.dir, { head: await repo.sha(), gitDir });
        expect(clean.admission?.admitted).toBe(true);
        expect(clean.admission?.indexHash).toBe(indexHash(gitDir) ?? "missing");

        appendFileSync(join(repo.dir, "a.txt"), "edit\n");
        unlinkSync(join(repo.dir, "b.txt"));
        writeFileSync(join(repo.dir, "new.txt"), "new\n");
        mkdirSync(join(repo.dir, "fresh", "deep"), { recursive: true });
        writeFileSync(join(repo.dir, "fresh", "deep", "x.txt"), "x\n");
        utimesSync(join(repo.dir, "touch.txt"), new Date(), new Date(Date.now() + 5_000));
        appendFileSync(join(repo.dir, "ignored", "kept.txt"), "more\n");

        const narrow = readNarrowStatus(repo.dir, { need: "all" });
        const full = readHookStatus(repo.dir);
        expect(narrow.ok && full.ok).toBe(true);

        if (!narrow.ok || !full.ok) {
            return;
        }

        expect(shape(narrow.value)).toEqual(shape(full.value.entries));
        expect(shape(narrow.value)).toContain("changed .M ignored/kept.txt");
        expect(shape(narrow.value)).toContain("untracked ?? fresh/");
        // diff --name-status, config status.showUntrackedFiles, ls-files --others.
        expect(narrow.cost.spawns).toBe(3);
        expect(full.cost.cpuMs).toBeGreaterThan(0);

        const deletions = readNarrowStatus(repo.dir, { need: "deletions" });
        expect(deletions.ok && shape(deletions.value)).toEqual(["changed .D b.txt"]);

        const asyncFull = await readHookStatusAsync(repo.dir, { pathspecs: ["a.txt"] });
        expect(asyncFull.ok && shape(asyncFull.value.entries)).toEqual(["changed .M a.txt"]);

        await repo.git(["add", "a.txt"]);
        const staged = admitWorktree(repo.dir, { head: await repo.sha(), gitDir });
        expect(staged.admission?.admitted).toBe(false);
        expect(staged.admission?.refusal).toBe("staged");
        expect(staged.status.ok).toBe(true);
    });

    it("a clean gitlink in the index refuses admission even with no .gitmodules", async () => {
        const fixture = await TestRepo.create({ prefix: "narrow-gitlink-" });
        const inner = await TestRepo.create({ prefix: "narrow-gitlink-inner-" });

        try {
            await fixture.commitMany({ files: { "a.txt": "a\n" }, message: "base" });
            await inner.commitMany({ files: { "x.txt": "x\n" }, message: "inner" });
            await fixture.git(["update-index", "--add", "--cacheinfo", `160000,${await inner.sha()},vendor/inner`]);
            await fixture.git(["commit", "-qm", "embed"]);
            const gitDir = worktreeGitDir(fixture.dir) ?? "";
            const admitted = admitWorktree(fixture.dir, { head: await fixture.sha(), gitDir });

            expect(admitted.admission?.admitted).toBe(false);
            expect(admitted.admission?.refusal).toBe("gitlink");
        } finally {
            fixture.cleanup();
            inner.cleanup();
        }
    });

    it("a failed git is ok: false, never an empty answer", async () => {
        const missing = join(repo.root, "no-such-folder");
        const sync = readHookStatus(missing);
        expect(sync.ok).toBe(false);
        expect(sync.ok ? "" : sync.reason).toBe("exit");
        expect(readNarrowStatus(missing, { need: "all" }).ok).toBe(false);
        expect((await readHookStatusAsync(missing)).ok).toBe(false);
    });

    it("a status read takes only exit 0 as an answer; other reads may take exit 1", () => {
        const differs = ["diff", "--no-index", "--quiet", "/dev/null", "a.txt"];
        expect(runGitSync(repo.dir, differs).ok).toBe(true);
        const strict = runGitSync(repo.dir, differs, undefined, [0]);
        expect(strict.ok).toBe(false);
        expect(strict.ok ? "" : strict.reason).toBe("exit");
    });
});
