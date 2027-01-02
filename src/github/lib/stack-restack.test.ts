import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { hermeticGitEnv, TestRepo } from "@genesiscz/utils/git/test-repo";
import { logger } from "@genesiscz/utils/logger";
import {
    createGitStackRestack,
    createNoopStackRestack,
    gitAt,
    gitAuthEnv,
    localObjectStore,
    pickOldBase,
    unknownBaseRefusal,
} from "./stack-restack";

describe("pickOldBase", () => {
    const inHistory = (shas: string[]) => async (sha: string) => shas.includes(sha);

    test("keeps the parent tip at merge time when the branch carries it", async () => {
        expect(await pickOldBase(["new-tip", "old-tip"], inHistory(["new-tip", "old-tip"]))).toBe("new-tip");
    });

    test("finds the earlier base tip a branch sits on after its parent was restacked", async () => {
        expect(await pickOldBase(["new-tip", "old-tip", "older-tip"], inHistory(["old-tip", "older-tip"]))).toBe(
            "old-tip"
        );
    });

    test("is null when the branch carries none of them", async () => {
        expect(await pickOldBase(["new-tip", "old-tip"], inHistory([]))).toBeNull();
        expect(await pickOldBase([], inHistory(["x"]))).toBeNull();
    });
});

describe("unknownBaseRefusal", () => {
    test("refuses a rebase only when the earlier base tips could not be read", () => {
        const input = { branch: "feat", newBase: "main" };

        expect(unknownBaseRefusal({ ...input, priorBaseShas: null })?.message).toContain("Refusing to rebase it");
        expect(unknownBaseRefusal({ ...input, priorBaseShas: [] })).toBeNull();
        expect(unknownBaseRefusal({ ...input, priorBaseShas: ["old-tip"] })).toBeNull();
        expect(unknownBaseRefusal(input)).toBeNull();
    });
});

describe("createNoopStackRestack", () => {
    test("returns expected head unchanged", async () => {
        const restack = createNoopStackRestack();
        const result = await restack.restackBranch({
            owner: "o",
            repo: "r",
            branch: "feat",
            expectedHeadSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            newBase: "main",
            oldBaseSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        });
        expect(result).toEqual({
            headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            rebased: false,
            alreadyLinear: true,
        });
    });
});

describe("gitAuthEnv", () => {
    test("carries the token as an extraheader in the environment, never in a URL", () => {
        const auth = gitAuthEnv("tok-123");
        expect(auth?.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
        const header = auth?.GIT_CONFIG_VALUE_0 ?? "";
        expect(Buffer.from(header.replace("AUTHORIZATION: basic ", ""), "base64").toString()).toBe(
            "x-access-token:tok-123"
        );
        expect(gitAuthEnv(undefined)).toBeUndefined();
    });
});

describe("restack subprocess behavior", () => {
    test("disables terminal and askpass prompts with and without a token", async () => {
        await env.testing.withOverrides({ GIT_TERMINAL_PROMPT: "1", GIT_ASKPASS: "/fixture/askpass" }, async () => {
            for (const token of [undefined, "fixture-token"]) {
                const result = await gitAt(process.cwd(), token).exec([
                    "-c",
                    `alias.probe=!printf '%s|%s' "$GIT_TERMINAL_PROMPT" "$GIT_ASKPASS"`,
                    "probe",
                ]);
                expect(result.success).toBe(true);
                expect(result.stdout.trim()).toBe("0|");
            }
        });
    });

    test("logs an unavailable object store and preserves the successful alternate", async () => {
        const cwd = mkdtempSync(join(tmpdir(), "restack-no-git-"));
        const debug = spyOn(logger, "debug");
        try {
            expect(await localObjectStore(cwd)).toBeUndefined();
            expect(debug).toHaveBeenCalledWith(
                expect.objectContaining({
                    cwd,
                    exitCode: expect.any(Number),
                    stderr: expect.stringContaining("not a git repository"),
                }),
                "local Git object store unavailable; fetching without an alternate"
            );
        } finally {
            debug.mockRestore();
            rmSync(cwd, { recursive: true, force: true });
        }
        expect(await localObjectStore()).toMatch(/[/\\]objects$/);
    });
});

describe("merge commits in a branch", () => {
    /** Runs with a repository on this disk in the place of github.com, and with no git setting of the machine. */
    async function withRemote(run: (remote: TestRepo) => Promise<void>): Promise<void> {
        const remote = await TestRepo.create({ branch: "main", prefix: "restack-remote-" });
        const hermetic = hermeticGitEnv();
        const names = Object.keys({ ...env.getProcessEnv(), ...hermetic }).filter((name) => name.startsWith("GIT_"));

        try {
            // The restack pushes into this repository, whatever is checked out in it.
            await remote.git(["config", "receive.denyCurrentBranch", "ignore"]);
            await env.testing.withOverrides(Object.fromEntries(names.map((name) => [name, hermetic[name]])), () =>
                run(remote)
            );
        } finally {
            rmSync(remote.root, { recursive: true, force: true });
        }
    }

    async function commitOn(remote: TestRepo, branch: string, name: string): Promise<string> {
        await remote.git(["checkout", "-q", branch]);
        return await remote.commit({ file: name, content: name, message: `add ${name}` });
    }

    /** `feat` took `main` in twice, as a branch does during its review rounds. */
    async function branchWithTwoMerges(remote: TestRepo): Promise<{ head: string; own: string[] }> {
        await remote.git(["branch", "feat"]);
        const own: string[] = [];

        for (const round of ["one", "two"]) {
            own.push(await commitOn(remote, "feat", `feat-${round}`));
            await commitOn(remote, "main", `main-${round}`);
            await remote.git(["checkout", "-q", "feat"]);
            await remote.git(["merge", "-q", "--no-edit", "main"]);
        }

        return { head: await remote.git(["rev-parse", "feat"]), own };
    }

    const input = (branch: string, expectedHeadSha: string) => ({
        owner: "o",
        repo: "r",
        branch,
        expectedHeadSha,
        newBase: "main",
        priorBaseShas: [],
    });
    const refs = (remote: TestRepo) => remote.git(["for-each-ref", "--format=%(refname) %(objectname)"]);

    test("a branch that holds its base and two merges of it is refused before anything is written", async () => {
        await withRemote(async (remote) => {
            const { head } = await branchWithTwoMerges(remote);
            const before = await refs(remote);
            const restack = createGitStackRestack({ remoteUrl: remote.dir });

            for (const step of [restack.restackBranch, restack.checkBranch]) {
                const refused = await step(input("feat", head)).then(
                    () => "not refused",
                    (error: Error) => error.message
                );
                expect(refused).toContain("feat holds 2 merge commit(s)");
                expect(refused.match(/Merge branch 'main' into feat/g)).toHaveLength(2);
                expect(refused).toContain("git checkout feat && git rebase origin/main\n");
                expect(refused).toContain("--ff-only");
            }

            expect(await refs(remote)).toBe(before);
        });
    });

    test("it is refused too when the base moved on, where a rebase would drop the merges without a word", async () => {
        await withRemote(async (remote) => {
            const { head } = await branchWithTwoMerges(remote);
            await commitOn(remote, "main", "main-three");
            const before = await refs(remote);
            const restack = createGitStackRestack({ remoteUrl: remote.dir });
            await expect(restack.restackBranch(input("feat", head))).rejects.toThrow("holds 2 merge commit(s)");
            expect(await refs(remote)).toBe(before);
        });
    });

    test("the merges of a parent that was made straight and landed do not stop its child", async () => {
        await withRemote(async (remote) => {
            const parent = await branchWithTwoMerges(remote);
            await remote.git(["branch", "child", parent.head]);
            const head = await commitOn(remote, "child", "child-own");
            await remote.git(["checkout", "-q", "main"]);
            await remote.git(["cherry-pick", ...parent.own]);
            const restack = createGitStackRestack({ remoteUrl: remote.dir });
            const result = await restack.restackBranch({ ...input("child", head), priorBaseShas: [parent.head] });
            expect(result.rebased).toBe(true);
            expect(await remote.git(["log", "--format=%s", "main..child"])).toBe("add child-own");
        });
    });

    test("a straight branch is rebased and pushed, and the check alone moves nothing", async () => {
        await withRemote(async (remote) => {
            await remote.git(["branch", "feat"]);
            const head = await commitOn(remote, "feat", "feat-one");
            await commitOn(remote, "main", "main-one");
            const before = await refs(remote);
            const restack = createGitStackRestack({ remoteUrl: remote.dir });
            await restack.checkBranch(input("feat", head));
            expect(await refs(remote)).toBe(before);
            const result = await restack.restackBranch(input("feat", head));
            const landed = await remote.git(["rev-parse", "feat", "feat~1", "main"]);
            const [feat, parent, main] = landed.split("\n");
            expect(result).toEqual({ headSha: feat, rebased: true, alreadyLinear: false });
            expect(parent).toBe(main);
        });
    });
});
