import { describe, expect, test } from "bun:test";
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { claimTip, prepareTip, releaseTip } from "./pushed-tip";

const ROOT = resolve(import.meta.dir, "../..");

// A test run inside another git process (a hook, a rebase --exec) inherits GIT_DIR and GIT_INDEX_FILE, which would
// point every git call below at the outer repository.
const env: Record<string, string | undefined> = { ...process.env };
delete env.GIT_DIR;
delete env.GIT_INDEX_FILE;
delete env.GIT_WORK_TREE;

function scratchRepo(): {
    root: string;
    git: (...args: string[]) => string;
    put: (file: string, text: string) => void;
} {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pushed-tip-")));
    const git = (...args: string[]): string => {
        const proc = Bun.spawnSync(
            [
                "git",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "commit.gpgsign=false",
                "-c",
                "user.name=Tip Test",
                "-c",
                "user.email=tip-test@example.com",
                ...args,
            ],
            { cwd: root, env, stdout: "pipe", stderr: "pipe" }
        );

        if (proc.exitCode !== 0) {
            throw new Error(`test fixture setup failed: git ${args.join(" ")}: ${proc.stderr.toString().trim()}`);
        }

        return proc.stdout.toString().trim();
    };
    const put = (file: string, text: string) => {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
    };

    git("init", "-q", "-b", "main");
    return { root, git, put };
}

function commitAll(git: (...args: string[]) => string, message: string): string {
    git("add", "-A");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
}

describe("pushed-tip", () => {
    test("checks out the pushed commit, not the files on disk, and cleans the kept clone for the next push", () => {
        const { root, git, put } = scratchRepo();
        put("src/app.txt", "BROKEN\n");
        const broken = commitAll(git, "broken");
        put("src/app.txt", "fixed\n");

        const first = prepareTip({ checkout: root, sha: broken });

        expect(first.fresh).toBe(true);
        expect(readFileSync(join(first.tip, "src/app.txt"), "utf8")).toBe("BROKEN\n");
        expect(git("status", "--porcelain")).toBe("M src/app.txt");
        expect(git("rev-parse", "HEAD")).toBe(broken);

        writeFileSync(join(first.tip, "leftover.ts"), "export {};\n");
        const fixed = commitAll(git, "fixed");
        const second = prepareTip({ checkout: root, sha: fixed });

        expect(second).toEqual({ tip: first.tip, fresh: false });
        expect(readFileSync(join(second.tip, "src/app.txt"), "utf8")).toBe("fixed\n");
        expect(existsSync(join(second.tip, "leftover.ts"))).toBe(false);
    });

    test("links every package into the clone, a workspace link to the clone's own copy, and rebuilds a broken clone without touching the checkout", () => {
        const { root, git, put } = scratchRepo();
        put(".gitignore", "node_modules\n");
        put("package.json", "{}\n");
        put("src/ws/index.ts", "export const ws = 1;\n");
        put("src/dashboard/package.json", "{}\n");
        const sha = commitAll(git, "packages");
        put("node_modules/pkg/index.js", "module.exports = 1;\n");
        put("node_modules/@scope/a/index.js", "module.exports = 2;\n");
        put("src/dashboard/node_modules/x/index.js", "module.exports = 3;\n");
        mkdirSync(join(root, "node_modules/@ws"));
        symlinkSync("../../src/ws", join(root, "node_modules/@ws/utils"));
        put("src/ws/index.ts", "export const ws = 2; // on disk only\n");

        const { tip } = prepareTip({ checkout: root, sha });

        expect(realpathSync(join(tip, "node_modules/@ws/utils"))).toBe(realpathSync(join(tip, "src/ws")));
        expect(readFileSync(join(tip, "node_modules/@ws/utils/index.ts"), "utf8")).toBe("export const ws = 1;\n");
        expect(realpathSync(join(tip, "node_modules/pkg"))).toBe(join(root, "node_modules/pkg"));
        expect(realpathSync(join(tip, "node_modules/@scope/a"))).toBe(join(root, "node_modules/@scope/a"));
        expect(realpathSync(join(tip, "src/dashboard/node_modules/x"))).toBe(
            join(root, "src/dashboard/node_modules/x")
        );

        // A clone whose HEAD is broken is no repository, and git would fall through to the checkout around it.
        writeFileSync(join(tip, ".git/HEAD"), "not a ref\n");
        const rebuilt = prepareTip({ checkout: root, sha });

        expect(rebuilt.fresh).toBe(true);
        expect(readFileSync(join(root, "node_modules/pkg/index.js"), "utf8")).toBe("module.exports = 1;\n");
        expect(readFileSync(join(root, "src/ws/index.ts"), "utf8")).toBe("export const ws = 2; // on disk only\n");
        expect(git("rev-parse", "HEAD")).toBe(sha);
    });

    test("one push holds the clone at a time, and a claim whose process is gone is taken over", async () => {
        const tip = join(realpathSync(mkdtempSync(join(tmpdir(), "pushed-tip-claim-"))), "tip");
        const other = Bun.spawn(["sleep", "30"], { env });

        try {
            await claimTip(tip, process.pid);
            await expect(claimTip(tip, other.pid, 50)).rejects.toThrow(/has held/);

            releaseTip(tip, other.pid);
            await expect(claimTip(tip, other.pid, 50)).rejects.toThrow(/has held/);

            releaseTip(tip, process.pid);
            await claimTip(tip, other.pid, 50);
        } finally {
            other.kill();
            await other.exited;
        }

        await claimTip(tip, process.pid, 50);
        releaseTip(tip, process.pid);
        expect(existsSync(`${tip}.owner`)).toBe(false);
    });
});

/**
 * The real `.githooks/pre-push` in a scratch repository whose stages are stubs: the typecheck stub fails when
 * `src/types.txt` holds BROKEN and the logging-guard stub fails when `src/app.txt` does, each reading its working
 * directory. A commit that breaks one of them, with the fix uncommitted, passed the hook before 2026-12-10.
 */
describe("pre-push hook reads the pushed commit", () => {
    function hookRepo() {
        const repo = scratchRepo();
        const { put, root } = repo;
        copyFileSync(join(ROOT, ".githooks/pre-push"), join(root, "pre-push"));
        mkdirSync(join(root, "scripts/ci"), { recursive: true });
        mkdirSync(join(root, "scripts/git"), { recursive: true });
        symlinkSync(join(ROOT, "scripts/ci/pushed-tip.ts"), join(root, "scripts/ci/pushed-tip.ts"));
        symlinkSync(join(ROOT, "scripts/ci/push-receipt.ts"), join(root, "scripts/ci/push-receipt.ts"));
        put(
            "package.json",
            '{ "private": true, "scripts": { "lint:dashboard": "true", "typecheck": "bun scripts/ci/typecheck.ts" } }\n'
        );
        put(
            "scripts/ci/typecheck.ts",
            'import { readFileSync } from "node:fs";\nif (readFileSync("src/types.txt", "utf8").includes("BROKEN")) {\n    console.log("typecheck probe: src/types.txt is BROKEN");\n    process.exit(1);\n}\n'
        );
        put(
            "scripts/ci/logging-guard.sh",
            'if grep -q BROKEN src/app.txt; then echo "logging probe: src/app.txt is BROKEN"; exit 1; fi\n'
        );

        for (const stub of [
            "scripts/ci/placeholder-check.sh",
            "scripts/ci/assistant-private-check.sh",
            "scripts/ci/ai-credentials-guard.sh",
            "scripts/ci/pid-safety-guard.sh",
        ]) {
            put(stub, "exit 0\n");
        }

        for (const stub of [
            "scripts/git/stack-children-guard.ts",
            "scripts/ci/lint-rules.ts",
            "scripts/ci/check-package-boundaries.ts",
            "scripts/ci/check-plugin-standalone.ts",
            "scripts/gen-harness-plugin.ts",
            "scripts/ci/jev-instrumentation-guard.ts",
            "scripts/ci/entrypoint-import-guard.ts",
        ]) {
            put(stub, "export {};\n");
        }

        put("src/app.txt", "ok\n");
        put("src/types.txt", "ok\n");
        return { ...repo, base: commitAll(repo.git, "base") };
    }

    function push(root: string, sha: string, base: string, extra: Record<string, string> = {}) {
        const proc = Bun.spawnSync(["sh", "pre-push", "origin"], {
            cwd: root,
            // Git runs its hooks with GIT_DIR set; the stages in the clone must not keep it.
            env: { ...env, GIT_DIR: join(root, ".git"), GT_PRE_PUSH_PROFILE: "0", ...extra },
            stdin: Buffer.from(`refs/heads/main ${sha} refs/heads/main ${base}\n`),
            stdout: "pipe",
            stderr: "pipe",
        });

        return { code: proc.exitCode, output: `${proc.stdout.toString()}${proc.stderr.toString()}` };
    }

    test("an uncommitted fix no longer hides a guard or a typecheck error the pushed commit carries", () => {
        const { root, git, put, base } = hookRepo();

        put("src/app.txt", "BROKEN\n");
        const brokenGuard = commitAll(git, "breaks the guard");
        put("src/app.txt", "ok\n");

        const viaClone = push(root, brokenGuard, base);
        expect(viaClone.output).toContain("▶ pushed commit");
        expect(viaClone.output).toContain("✖ logging-guard failed");
        expect(viaClone.output).toContain("logging probe: src/app.txt is BROKEN");
        expect(viaClone.code).toBe(1);

        // The hole the clone closes: the files on disk hold the fix, so a stage that reads them passes.
        const onDisk = push(root, brokenGuard, base, { GT_PRE_PUSH_TIP: "disk" });
        expect(onDisk.output).not.toContain("▶ pushed commit");
        expect(onDisk.output).toContain("✔ pre-push passed");
        expect(onDisk.code).toBe(0);

        const fixed = commitAll(git, "fixes the guard");
        const clean = push(root, fixed, base);
        expect(clean.output).not.toContain("▶ pushed commit");
        expect(clean.code).toBe(0);

        put("src/types.txt", "BROKEN\n");
        const brokenTypes = commitAll(git, "breaks the types");
        put("src/types.txt", "ok\n");
        const typecheck = push(root, brokenTypes, fixed);
        expect(typecheck.output).toContain("typecheck probe: src/types.txt is BROKEN");
        expect(typecheck.output).toContain("✖ typecheck failed");
        expect(typecheck.code).toBe(1);

        const typesFixed = commitAll(git, "fixes the types");
        put("scratch.ts", "export const scratch = 1;\n");
        const untracked = push(root, typesFixed, fixed);
        expect(untracked.output).toContain("▶ pushed commit");
        expect(untracked.code).toBe(0);

        // The hook never moved the checkout: same HEAD, and only the untracked file differs.
        expect(git("rev-parse", "HEAD")).toBe(typesFixed);
        expect(git("status", "--porcelain")).toBe("?? scratch.ts");
    }, 60_000);

    test("a retry of a passed push runs only the probe, and any change to what decides the result runs every stage", () => {
        const { root, git, put, base } = hookRepo();
        const markers = join(realpathSync(mkdtempSync(join(tmpdir(), "push-markers-"))), "markers.txt");
        writeFileSync(markers, "host\tacme\\.example\n");
        const again = (sha: string, rangeBase = base) =>
            push(root, sha, rangeBase, { PLACEHOLDER_MARKERS_FILE: markers });
        const reused = "already passed every stage";

        put("src/app.txt", "BROKEN\n");
        const broken = commitAll(git, "breaks a guard");
        expect(again(broken).code).toBe(1);
        // A failed run writes none: the retry runs the guards again and fails again.
        expect(again(broken).output).toContain("✖ logging-guard failed");

        put("src/app.txt", "ok\n");
        const good = commitAll(git, "fixes it");
        const first = again(good);
        expect(first.output).not.toContain(reused);
        expect(first.code).toBe(0);

        const retry = again(good);
        expect(retry.output).toContain(reused);
        expect(retry.output).toContain("▶ placeholder-check");
        expect(retry.output).not.toContain("▶ bun run typecheck");
        expect(retry.code).toBe(0);

        // Another range base, another needle list and another checking script are other pushes.
        expect(again(good, broken).output).not.toContain(reused);
        writeFileSync(markers, "host\tother\\.example\n");
        expect(again(good).output).not.toContain(reused);
        expect(again(good).output).toContain(reused);
        put("scripts/ci/logging-guard.sh", "exit 0\n");
        expect(again(good).output).not.toContain(reused);
    }, 60_000);

    test("a source file that another process edits during the stages leaves no receipt, also when the edit is taken back", () => {
        const { root, git, put } = hookRepo();
        // The dashboard lint is the first stage after the start is taken: it plays the other process. The pushed
        // commits hold no JSON, so no Biome that may be on PATH judges this fixture's layout.
        put(
            "package.json",
            '{ "private": true, "scripts": { "lint:dashboard": "sh scripts/ci/other-process.sh", "typecheck": "bun scripts/ci/typecheck.ts" } }\n'
        );
        const base = commitAll(git, "another process edits during the stages");
        put("scripts/ci/other-process.sh", "cp src/types.txt .git/kept && echo ok > src/types.txt\n");
        put("src/types.txt", "BROKEN\n");
        const broken = commitAll(git, "breaks the types");

        // The stages read the other process's fix, so this run passes on files the commit does not hold.
        expect(push(root, broken, base).code).toBe(0);
        git("checkout", "--", "src/types.txt");
        const retry = push(root, broken, base);
        expect(retry.output).not.toContain("already passed every stage");

        git("checkout", "--", "src/types.txt");
        put(
            "scripts/ci/other-process.sh",
            "cp src/app.txt .git/kept && echo x > src/app.txt && cp .git/kept src/app.txt\n"
        );
        put("src/types.txt", "ok\n");
        const good = commitAll(git, "takes its edit back");
        expect(push(root, good, base).code).toBe(0);
        expect(git("status", "--porcelain")).toBe("");
        expect(push(root, good, base).output).not.toContain("already passed every stage");

        put("scripts/ci/other-process.sh", "echo x > src/helper.ts && unlink src/helper.ts\n");
        const helped = commitAll(git, "a file comes and goes");
        expect(push(root, helped, base).code).toBe(0);
        expect(git("status", "--porcelain")).toBe("");
        expect(push(root, helped, base).output).not.toContain("already passed every stage");
    }, 60_000);
});
