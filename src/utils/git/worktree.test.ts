import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sameBytes, shareDependencyFiles, shareTrackedFiles } from "@genesiscz/utils/git/share-source";
import { hermeticGitEnv } from "@genesiscz/utils/git/test-repo";
import {
    getMainRepoRootSync,
    listWorktrees,
    resolveWorktreeBasePath,
    worktreeByBranch,
} from "@genesiscz/utils/git/worktree";
import { logger } from "@genesiscz/utils/logger";
import { getCloneId, supportsClone } from "@genesiscz/utils/macos/apfs";

/** `getMainRepoRootSync` answers "which checkout owns this directory" for two
 *  consumers that resolve durable state from it: the clones daemon registers
 *  the script path of the MAIN checkout (a worktree is deleted a week later),
 *  and `~/.claude/projects/` lookups encode that path. Both break silently on
 *  a wrong answer, so the contract is pinned here against real git. */
describe("getMainRepoRootSync", () => {
    let outer: string;
    let main: string;
    let worktree: string;

    const git = (cwd: string, ...args: string[]): void => {
        execFileSync("git", args, { cwd, env: hermeticGitEnv(), encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] });
    };

    beforeAll(() => {
        outer = realpathSync(mkdtempSync(join(tmpdir(), "gt-worktree-")));
        main = join(outer, "main");
        worktree = join(outer, "linked");
        mkdirSync(main, { recursive: true });
        git(main, "init", "-b", "main");
        git(main, "config", "user.email", "tester@example.com");
        git(main, "config", "user.name", "Tester");
        writeFileSync(join(main, "README.md"), "seed\n");
        git(main, "add", "README.md");
        git(main, "commit", "-m", "seed");
        git(main, "worktree", "add", "-b", "side", worktree);
        mkdirSync(join(main, "src", "deep"), { recursive: true });
        mkdirSync(join(worktree, "src", "deep"), { recursive: true });
    });

    afterAll(() => {
        rmSync(outer, { recursive: true, force: true });
    });

    it("returns the checkout root from the main checkout root", () => {
        expect(getMainRepoRootSync(main)).toBe(main);
    });

    it("returns the checkout root from a subdirectory of the main checkout", () => {
        // The two-query form returned the subdirectory itself here, so the
        // daemon registered a script path that does not exist.
        expect(getMainRepoRootSync(join(main, "src", "deep"))).toBe(main);
    });

    it("returns the MAIN checkout root from a linked worktree", () => {
        expect(getMainRepoRootSync(worktree)).toBe(main);
    });

    it("returns the MAIN checkout root from a subdirectory of a linked worktree", () => {
        expect(getMainRepoRootSync(join(worktree, "src", "deep"))).toBe(main);
    });

    it("listWorktrees keeps a newline inside a worktree path", async () => {
        const path = join(outer, "wt\nline");
        git(main, "worktree", "add", "-b", "newline", path);
        const listed = await listWorktrees(main);
        expect(listed.map((w) => [w.path, w.branch, w.isMain])).toEqual([
            [main, "main", true],
            [worktree, "side", false],
            [path, "newline", false],
        ]);
    });

    it("returns the directory unchanged outside any repository", () => {
        const plain = realpathSync(mkdtempSync(join(tmpdir(), "gt-norepo-")));
        try {
            expect(getMainRepoRootSync(plain)).toBe(plain);
        } finally {
            rmSync(plain, { recursive: true, force: true });
        }
    });
});

describe("worktreeByBranch", () => {
    it("maps each branch to its worktree; the main checkout loses a tie and a bare entry is skipped", () => {
        const byBranch = worktreeByBranch([
            { path: "/work/app", head: "a", branch: "feat/x", isBare: false, isMain: true },
            { path: "/work/app-x", head: "a", branch: "feat/x", isBare: false, isMain: false },
            { path: "/work/app-y", head: "b", branch: "feat/y", isBare: false, isMain: false },
            { path: "/work/app.git", head: "c", branch: "main", isBare: true, isMain: false },
            { path: "/work/app-detached", head: "d", branch: null, isBare: false, isMain: false },
        ]);

        expect([...byBranch]).toEqual([
            ["feat/x", "/work/app-x"],
            ["feat/y", "/work/app-y"],
        ]);
    });
});

describe("resolveWorktreeBasePath", () => {
    let repo: string;
    let gitignore: string;

    beforeEach(() => {
        repo = realpathSync(mkdtempSync(join(tmpdir(), "gt-worktree-base-")));
        gitignore = join(repo, ".gitignore");
    });

    afterEach(() => {
        rmSync(repo, { recursive: true, force: true });
    });

    // Write-only (0200): reading fails with EACCES while a write would still succeed, which is exactly
    // when the old code appended the pattern to "" and replaced every line the user had.
    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "a .gitignore that cannot be read is left byte-identical instead of being replaced by one line",
        async () => {
            const original = "node_modules/\n.env\ndist/\n";
            writeFileSync(gitignore, original);
            chmodSync(gitignore, 0o200);

            try {
                await expect(resolveWorktreeBasePath(repo)).rejects.toThrow(gitignore);
            } finally {
                chmodSync(gitignore, 0o644);
            }

            expect(readFileSync(gitignore, "utf8")).toBe(original);
        }
    );

    it("a readable .gitignore keeps every line and gains the pattern once", async () => {
        writeFileSync(gitignore, "node_modules/\n.env");

        expect(await resolveWorktreeBasePath(repo)).toBe(join(repo, ".claude", "worktrees"));
        expect(readFileSync(gitignore, "utf8")).toBe("node_modules/\n.env\n.claude/worktrees/\n");

        await resolveWorktreeBasePath(repo);
        expect(readFileSync(gitignore, "utf8")).toBe("node_modules/\n.env\n.claude/worktrees/\n");
    });

    it("a missing .gitignore is created with the pattern", async () => {
        expect(await resolveWorktreeBasePath(repo)).toBe(join(repo, ".claude", "worktrees"));
        expect(readFileSync(gitignore, "utf8")).toBe("\n.claude/worktrees/\n");
    });
});

describe.skipIf(process.platform !== "darwin")("shareTrackedFiles", () => {
    let outer: string;
    let main: string;
    let worktree: string;

    const git = (cwd: string, ...args: string[]): string =>
        execFileSync("git", args, { cwd, env: hermeticGitEnv(), encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] });
    const read = (root: string, name: string): string => readFileSync(join(root, name), "utf8");

    beforeEach(() => {
        outer = realpathSync(mkdtempSync(join(tmpdir(), "gt-share-source-")));
        main = join(outer, "main");
        worktree = join(outer, "linked");
        mkdirSync(join(main, "src"), { recursive: true });
        git(main, "init", "-b", "main");
        git(main, "config", "user.email", "tester@example.com");
        git(main, "config", "user.name", "Tester");
        writeFileSync(join(main, "same.txt"), "same\n");
        writeFileSync(join(main, "src", "edited.ts"), "one\n");
        writeFileSync(join(main, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
        writeFileSync(join(main, "gone.txt"), "gone\n");
        git(main, "add", ".");
        git(main, "commit", "-m", "seed");
        git(main, "worktree", "add", "-b", "side", worktree);
    });

    afterEach(() => {
        rmSync(outer, { recursive: true, force: true });
    });

    // TMPDIR can lie on a volume without clones, where sharing only throws.
    const itClones = it.skipIf(process.platform !== "darwin" || !supportsClone(tmpdir()));

    itClones("clones the files both checkouts hold, and nothing else", async () => {
        // Uncommitted work of the same length, hidden from git: the size and `git status` both call it unchanged.
        git(main, "update-index", "--assume-unchanged", "src/edited.ts");
        writeFileSync(join(main, "src", "edited.ts"), "two\n");
        rmSync(join(main, "gone.txt"));

        const result = await shareTrackedFiles({ from: main, to: worktree });

        expect(result).toEqual({ shared: 2, bytes: "same\n".length + "#!/bin/sh\n".length, kept: 2 });
        expect(getCloneId(join(worktree, "same.txt"))).toBe(getCloneId(join(main, "same.txt")));
        expect(read(worktree, "src/edited.ts")).toBe("one\n");
        expect(read(worktree, "gone.txt")).toBe("gone\n");
        expect(statSync(join(worktree, "run.sh")).mode & 0o111).toBe(0o111);
        expect(git(worktree, "status", "--porcelain")).toBe("");
    });

    itClones(
        "keeps each file's own time, an edit made while it was compared, and a file with a second name",
        async () => {
            const old = new Date("2026-01-02T03:04:05.678Z");
            utimesSync(join(main, "same.txt"), new Date("2025-05-05T05:05:05Z"), new Date("2025-05-05T05:05:05Z"));
            utimesSync(join(worktree, "same.txt"), old, old);
            const timeNs = () => statSync(join(worktree, "same.txt"), { bigint: true }).mtimeNs;
            const before = timeNs();
            linkSync(join(worktree, "run.sh"), join(outer, "second-name"));

            const result = await shareTrackedFiles({
                from: main,
                to: worktree,
                onCompared: (path) => {
                    if (path === "src/edited.ts") {
                        writeFileSync(join(worktree, path), "mid\n");
                    }
                },
            });

            expect(result).toMatchObject({ shared: 2, kept: 2 });
            expect(timeNs()).toBe(before);
            expect(getCloneId(join(worktree, "same.txt"))).toBe(getCloneId(join(main, "same.txt")));
            expect(read(worktree, "src/edited.ts")).toBe("mid\n");
            expect(statSync(join(worktree, "run.sh")).ino).toBe(statSync(join(outer, "second-name")).ino);
        }
    );

    itClones("shares equal files of installed packages, and leaves other ignored files alone", async () => {
        for (const root of [main, worktree]) {
            mkdirSync(join(root, "app/node_modules/pkg/vendor"), { recursive: true });
            mkdirSync(join(root, "cache"), { recursive: true });
            writeFileSync(join(root, "app/node_modules/pkg/vendor/equal.js"), "x".repeat(9_000));
            writeFileSync(join(root, "cache/equal.bin"), "y".repeat(9_000));
        }
        writeFileSync(join(main, "app/node_modules/pkg/patched.js"), "1".repeat(9_000));
        writeFileSync(join(worktree, "app/node_modules/pkg/patched.js"), "2".repeat(9_000));

        expect(await shareDependencyFiles({ from: main, to: worktree })).toEqual({ shared: 1, bytes: 9_000, kept: 1 });
        const same = (name: string) => getCloneId(join(main, name)) === getCloneId(join(worktree, name));
        expect(same("app/node_modules/pkg/vendor/equal.js")).toBe(true);
        expect(same("cache/equal.bin")).toBe(false);
        expect(read(worktree, "app/node_modules/pkg/patched.js")).toBe("2".repeat(9_000));
    });

    itClones("a second run changes nothing", async () => {
        const first = await shareTrackedFiles({ from: main, to: worktree });
        const inode = statSync(join(worktree, "same.txt")).ino;

        expect(await shareTrackedFiles({ from: main, to: worktree })).toEqual(first);
        expect(statSync(join(worktree, "same.txt")).ino).toBe(inode);
    });

    itClones("with core.ignoreStat, a new worktree still gets the committed content", async () => {
        git(main, "config", "core.ignoreStat", "true");
        const ignoring = join(outer, "ignoring");
        git(main, "worktree", "add", "-b", "ignoring", ignoring);
        writeFileSync(join(main, "src", "edited.ts"), "two\n");

        await shareTrackedFiles({ from: main, to: ignoring });

        expect(read(ignoring, "src/edited.ts")).toBe("one\n");
        expect(getCloneId(join(ignoring, "same.txt"))).toBe(getCloneId(join(main, "same.txt")));
    });

    itClones("a git that cannot write the index leaves no uncommitted content behind", async () => {
        git(main, "update-index", "--assume-unchanged", "src/edited.ts");
        writeFileSync(join(main, "src", "edited.ts"), "two\n");
        writeFileSync(join(main, ".git", "worktrees", "linked", "index.lock"), "");

        await shareTrackedFiles({ from: main, to: worktree }).catch((err) => {
            logger.debug({ err }, "sharing failed with a locked index");
        });

        expect(read(worktree, "src/edited.ts")).toBe("one\n");
    });

    it("compares in chunks to the last byte and the full length", async () => {
        const left = join(outer, "compare-left");
        const right = join(outer, "compare-right");
        writeFileSync(left, "0123456789");

        for (const [content, same] of [
            ["0123456789", true],
            ["012345678x", false],
            ["012345678", false],
            ["0123456789a", false],
        ] as const) {
            writeFileSync(right, content);
            expect(await sameBytes(left, right, 4)).toBe(same);
        }
    });

    itClones("a later edit on one side never shows on the other", async () => {
        await shareTrackedFiles({ from: main, to: worktree });
        writeFileSync(join(worktree, "same.txt"), "mine\n");

        expect(read(main, "same.txt")).toBe("same\n");
        expect(git(worktree, "status", "--porcelain")).toBe(" M same.txt\n");
    });

    it("refuses the main checkout", async () => {
        await expect(shareTrackedFiles({ from: worktree, to: main })).rejects.toThrow("not a linked worktree");
    });
});
