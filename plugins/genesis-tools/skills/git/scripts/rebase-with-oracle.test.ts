import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { isolatedGitEnv, TestRepo } from "@genesiscz/utils/git/test-repo";

const SCRIPT = join(import.meta.dir, "rebase-with-oracle.ts");

interface RunResult {
    exitCode: number;
    stdout: string;
    stderr: string;
}

/** The CLI as a real process, awaited (not `Bun.spawnSync`, see recommit.test.ts). */
async function run(repo: TestRepo, args: string[]): Promise<RunResult> {
    const proc = Bun.spawn([process.execPath, SCRIPT, ...args, "--worktree", repo.dir], {
        env: isolatedGitEnv(),
        cwd: repo.dir,
        stdout: "pipe",
        stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);
    return { exitCode, stdout, stderr };
}

async function subjects(repo: TestRepo, range: string): Promise<string[]> {
    return (await repo.git(["log", "--reverse", "--format=%s", range])).split("\n").filter(Boolean);
}

async function tagOracle(repo: TestRepo, from: string, files: Record<string, string>): Promise<string> {
    await repo.checkout(from);
    await repo.checkout("oracle-src", { create: true });
    await repo.commitMany({ files, message: "oracle" });
    const tree = await repo.tree("oracle-src");
    await repo.git(["tag", "oracle/t", tree]);
    return tree;
}

let repo: TestRepo;

afterEach(() => {
    repo?.cleanup();
});

/**
 * feat replays three commits onto master. "feat a" conflicts on a.txt and the oracle takes the
 * base's a.txt, so the resolution empties it. "feat c" adds the c.txt master already added, so
 * git itself empties it. Only "feat b" carries content the base lacks.
 */
async function emptiedScenario(): Promise<{ oracleTree: string; featA: string }> {
    repo = await TestRepo.create({ prefix: "rwo-empty-" });
    await repo.commit({ file: "a.txt", content: "one\n", message: "app" });
    await repo.checkout("feat", { create: true });
    const featA = await repo.commit({ file: "a.txt", content: "two\n", message: "feat a" });
    await repo.commit({ file: "b.txt", content: "b\n", message: "feat b" });
    await repo.commit({ file: "c.txt", content: "c\n", message: "feat c" });
    await repo.checkout("master");
    await repo.commitMany({ files: { "a.txt": "three\n", "c.txt": "c\n" }, message: "upstream" });
    const oracleTree = await tagOracle(repo, "master", { "b.txt": "b\n" });
    await repo.checkout("feat");
    return { oracleTree, featA };
}

describe("rebase-with-oracle without flags", () => {
    test("drops a commit the resolution emptied and one git emptied, as before", async () => {
        const { oracleTree } = await emptiedScenario();
        const res = await run(repo, ["oracle/t", "master"]);

        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain("(resolution left this commit empty -> skip)");
        expect(res.stdout).toContain("TREE == ORACLE");
        expect(await subjects(repo, "master..HEAD")).toEqual(["feat b"]);
        expect(await repo.tree("HEAD")).toBe(oracleTree);
    });
});

describe("rebase-with-oracle --empty=keep", () => {
    test("keeps both emptied commits, with the original author, date and message", async () => {
        const { oracleTree, featA } = await emptiedScenario();
        const res = await run(repo, ["oracle/t", "master", "--empty=keep"]);

        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain("keep it empty, --empty=keep");
        expect(await subjects(repo, "master..HEAD")).toEqual(["feat a", "feat b", "feat c"]);
        expect(await repo.tree("HEAD")).toBe(oracleTree);

        const [keptA, , keptC] = (await repo.git(["rev-list", "--reverse", "master..HEAD"])).split("\n");
        expect(await repo.git(["diff-tree", "--no-commit-id", "-r", keptA!])).toBe("");
        expect(await repo.git(["diff-tree", "--no-commit-id", "-r", keptC!])).toBe("");

        const authorOf = (sha: string) => repo.git(["log", "-1", "--format=%an <%ae> %at%n%B", sha]);
        expect(await authorOf(keptA!)).toBe(await authorOf(featA));
    });

    test("refuses an unknown mode with the usage line", async () => {
        await emptiedScenario();
        const res = await run(repo, ["oracle/t", "master", "--empty=stop"]);

        expect(res.exitCode).toBe(2);
        expect(res.stderr).toContain("--empty=keep|drop");
    });
});

describe("rebase-with-oracle --upstream", () => {
    test("moves only the layer's own commits onto the rewritten parent", async () => {
        repo = await TestRepo.create({ prefix: "rwo-upstream-" });
        await repo.commit({ file: "a.txt", content: "one\n", message: "app" });
        await repo.checkout("parent", { create: true });
        const oldParent = await repo.commit({ file: "p.txt", content: "p1\n", message: "parent work" });
        await repo.checkout("child", { create: true });
        await repo.commit({ file: "c.txt", content: "c1\n", message: "child work" });
        await repo.checkout("master");
        await repo.commit({ file: "m.txt", content: "m\n", message: "upstream" });
        await repo.checkout("parent");
        await repo.git(["reset", "-q", "--hard", "master"]);
        await repo.commit({ file: "p.txt", content: "p2\n", message: "parent work" });
        const oracleTree = await tagOracle(repo, "parent", { "c.txt": "c1\n" });
        await repo.checkout("child");

        const res = await run(repo, ["oracle/t", "parent", "--upstream", oldParent]);

        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain("stops=0");
        expect(res.stdout).toContain("every surviving commit is line-identical");
        expect(await subjects(repo, "parent..HEAD")).toEqual(["child work"]);
        expect(await repo.tree("HEAD")).toBe(oracleTree);
    });
});

describe("rebase-with-oracle with a base that moves", () => {
    test("counts and audits against the commit the base named before the rebase", async () => {
        repo = await TestRepo.create({ prefix: "rwo-moving-base-" });
        await repo.commit({ file: "a.txt", content: "one\n", message: "app" });
        await repo.checkout("feat", { create: true });
        await repo.commit({ file: "b.txt", content: "b\n", message: "feat b" });
        await repo.checkout("master");
        await repo.commit({ file: "m.txt", content: "m\n", message: "upstream" });
        const oracleTree = await tagOracle(repo, "master", { "b.txt": "b\n" });
        // HEAD@{1} names master now and the pre-rebase tip of feat once the rebase has moved HEAD.
        await repo.checkout("master");
        await repo.checkout("feat");

        const res = await run(repo, ["oracle/t", "HEAD@{1}"]);

        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain("commits on top of HEAD@{1}: 1\n");
        expect(res.stdout).toContain("every surviving commit is line-identical");
        expect(await repo.tree("HEAD")).toBe(oracleTree);
    });
});

describe("rebase-with-oracle --empty=keep --reapply-cherry-picks", () => {
    test("a commit whose patch is already upstream survives as an empty commit", async () => {
        repo = await TestRepo.create({ prefix: "rwo-cherry-" });
        await repo.commit({ file: "a.txt", content: "one\n", message: "app" });
        await repo.checkout("feat", { create: true });
        const featSame = await repo.commit({ file: "a.txt", content: "two\n", message: "feat same" });
        await repo.commit({ file: "b.txt", content: "b\n", message: "feat b" });
        await repo.checkout("master");
        await repo.commit({ file: "a.txt", content: "two\n", message: "upstream same" });
        const oracleTree = await tagOracle(repo, "master", { "b.txt": "b\n" });
        await repo.checkout("feat");

        const res = await run(repo, ["oracle/t", "master", "--empty=keep", "--reapply-cherry-picks"]);

        expect(res.exitCode).toBe(0);
        expect(await subjects(repo, "master..HEAD")).toEqual(["feat same", "feat b"]);
        expect(await repo.tree("HEAD")).toBe(oracleTree);

        const [kept] = (await repo.git(["rev-list", "--reverse", "master..HEAD"])).split("\n");
        expect(await repo.git(["diff-tree", "--no-commit-id", "-r", kept!])).toBe("");

        const authorOf = (sha: string) => repo.git(["log", "-1", "--format=%an <%ae> %at%n%B", sha]);
        expect(await authorOf(kept!)).toBe(await authorOf(featSame));
    });
});

describe("rebase-with-oracle --audit-only --upstream", () => {
    test("an --upstream that does not resolve is a precondition error, not a clean audit", async () => {
        repo = await TestRepo.create({ prefix: "rwo-audit-" });
        await repo.commit({ file: "a.txt", content: "one\n", message: "app" });

        const res = await run(repo, ["--audit-only", "HEAD", "master", "--upstream", "no-such-ref"]);

        expect(res.exitCode).toBe(2);
        expect(res.stderr).toContain("no-such-ref does not resolve to a commit");
    });
});
