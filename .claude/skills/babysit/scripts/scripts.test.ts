import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { REPLY_SEVERITIES } from "@app/github/lib/round/reply-file";
import type { execTool } from "@genesiscz/utils/cli";
import { toolsEntrypoint } from "@genesiscz/utils/cli/tools";
import { env } from "@genesiscz/utils/env";
import { waitForPath } from "@genesiscz/utils/fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { isProcessAlive } from "@genesiscz/utils/process-alive";
import { declaredReviewClass } from "@genesiscz/utils/review-text/declared-class";
import { pendingAsideDirs, type RmRequest, saveRmRequest } from "@genesiscz/utils/rm";
import { chainSegments, listPending, type RunEntry, ritualCommand, watchApprovals } from "./approve-codex";
import { auditPr } from "./audit-reviews";
import { type ConflictPick, resolutionProblems, resolveConflictText } from "./conflicts";
import { reviewInput } from "./fetch-threads";
import { formatStack } from "./fill-brief-stack";
import { PRE_PUSH_GUARDS, postStep } from "./integrate";
import { mergeGate, recordLandingPush } from "./land";
import { appendEvent, readEvents, renderMarkdown } from "./ledger";
import { trainOrder, trainRow } from "./merge-train";
import { continueVersionPick } from "./pick-unified";
import { summarize, testEvidence } from "./plant";
import { hitsInAddedLines, probeAddedLines } from "./probe";
import { resolveSameText } from "./resolve-same";
import { classifyPatch } from "./restack-verify";
import { reviewBrief, reviewSpawnCommand } from "./review-brief";
import {
    blockingLabel,
    ciOf,
    type Gh,
    ghUntil,
    hiddenFailures,
    mergeBlockers,
    readPr,
    readRecentReviewers,
    reviewersOf,
    settled,
} from "./review-state";
import { readRounds, roundLine, waitForRounds } from "./round-ready";
import { DEADLINE_EXIT, launch, loadRun, parsePrArgs, runPaths } from "./run";
import { trySwiftSlot } from "./swift-slot";
import { parseSwiftTargets, typecheckPackage } from "./swift-typecheck";
import {
    buildOutputKind,
    isLiveQuarantine,
    judge,
    judgeOwn,
    moveBlocker,
    OpenFiles,
    openFiles,
    ownBuildOutput,
    ownSessionDirs,
    recentOpenFiles,
    recentPending,
} from "./tmp-reclaim";
import { behindReport, behindUnified, lacksChanges } from "./unified-behind";
import {
    conflictedFiles,
    higherVersionSide,
    newExecutablesStall,
    prepGit,
    resolveVersionConflicts,
    resolveVersionText,
    spawnGit,
    unpickedCommits,
} from "./versions";
import { changedLines } from "./watch-reviews";
import { createTaskLookup, pump } from "./watch-workers";

describe("safe restack helpers", () => {
    const block = (a: string, b: string) => `<<<<<<< HEAD\n${a}\n=======\n${b}\n>>>>>>> change\n`;
    /** A temp repository with hooks off and a test identity: `run` returns git's result, `git` asserts exit 0 and
     * returns the trimmed stdout. */
    const tempRepo = (prefix = "restack-verify-") => {
        const cwd = fs.mkdtempSync(join(tmpdir(), prefix));
        const run = (...args: string[]) =>
            Bun.spawnSync(
                [
                    "git",
                    "-c",
                    "core.hooksPath=/dev/null",
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.com",
                    ...args,
                ],
                { cwd, env: process.env, stdout: "pipe", stderr: "pipe" }
            );
        const git = (...args: string[]) => {
            const p = run(...args);
            expect(p.exitCode, p.stderr.toString()).toBe(0);
            return p.stdout.toString().trim();
        };
        git("init", "-q", "-b", "main");
        return { cwd, run, git };
    };
    /** A repository whose base commit holds `f.ts` with `initial`; `commit` writes `f.ts` anew on top of `from`. */
    const fileRepo = (initial: string) => {
        const { cwd, git } = tempRepo();
        const commit = (from: string, content: string, message: string) => {
            git("checkout", "-q", "--detach", from);
            fs.writeFileSync(join(cwd, "f.ts"), content);
            git("commit", "-qam", message);
            return git("rev-parse", "HEAD");
        };
        fs.writeFileSync(join(cwd, "f.ts"), initial);
        git("add", "f.ts");
        git("commit", "-qm", "base");
        return { cwd, git, base: git("rev-parse", "HEAD"), commit };
    };
    const stringFile = (text: string) => `export const s = "${text}";\n`;
    const verify = (cwd: string, args: string[]) =>
        Bun.spawnSync(["bun", join(import.meta.dir, "restack-verify.ts"), ...args], {
            cwd,
            env: process.env,
            stdout: "pipe",
            stderr: "pipe",
        });

    test("resolves spaces between script tokens but preserves real conflicts", () => {
        expect(resolveSameText("a.ts", block("const x = [1, 2];", "const x=[1,2];")).text).toBe("const x = [1, 2];\n");
        expect(resolveSameText("a.ts", block("    foo(); ", "foo();")).unresolved).toBe(0);
        // A trailing comma is a token: the comparison is spaces only.
        expect(resolveSameText("a.ts", block("const x = [1,];", "const x = [1];")).unresolved).toBe(1);
        expect(resolveSameText("a.ts", block("one", "two")).unresolved).toBe(1);
        expect(resolveSameText("a.ts", block('"a b"', '"ab"')).unresolved).toBe(1);
        expect(resolveSameText("a.ts", block('f(",]")', 'f("]")')).unresolved).toBe(1);
        expect(resolveSameText("a.ts", block("return x", "returnx")).unresolved).toBe(1);
    });

    test("fails closed on spaces that carry meaning", () => {
        // A line break after `return` makes it return undefined.
        const asi = `function f(value: number) {\n${block("    return\n        value;", "    return value;")}}\n`;
        expect(resolveSameText("a.ts", asi).unresolved).toBe(1);
        // A line break between two statements (`a\n++b`) is not the space in `a ++b`.
        expect(resolveSameText("a.ts", block("a\n++b", "a ++b")).unresolved).toBe(1);
        // TypeScript reads `a! = b` as an assignment and `a != b` as a comparison.
        expect(resolveSameText("a.ts", block("a! = b;", "a != b;")).unresolved).toBe(1);
        // The block sits inside a template literal, so its indentation is string content.
        expect(resolveSameText("a.ts", `const s = \`\n${block("  hello", "hello")}\`;\n`).unresolved).toBe(1);
        // Indentation is syntax in Python and YAML; files without a tokenizer resolve only when byte-identical.
        expect(resolveSameText("a.py", block("    x = 1", "x = 1")).unresolved).toBe(1);
        expect(resolveSameText("a.yaml", block("a: 1 ", "a: 1")).unresolved).toBe(1);
        expect(resolveSameText("a.json", `{\n${block('    "a": [1, 2]', '"a":[1,2]')}}\n`).unresolved).toBe(0);
        expect(resolveSameText("a.json", `{\n${block('    "a": 1.0', '"a": 1')}}\n`).unresolved).toBe(1);
        expect(resolveSameText("a.json", `{\n${block('    "a": "x y"', '"a": "xy"')}}\n`).unresolved).toBe(1);
    });

    test("only resolves a version line when it is the version file's only conflict", () => {
        const file = ".claude-plugin/marketplace.json";
        const version = block('  "version": "1.2.3",', '  "version": "1.3.0",');
        expect(resolveSameText(file, version).text).toContain('"1.3.0"');
        expect(resolveSameText(file, version + block('"name": "a"', '"name": "b"')).unresolved).toBeGreaterThan(0);
        expect(resolveSameText(file, block('"version": "1.0.0-beta.1"', '"version": "1.0.0"')).text).toContain(
            '"1.0.0"'
        );
    });

    test("classifies per-file patches", () => {
        const kept = { equalsReference: false, absorbed: false };
        expect(classifyPatch({ ...kept, oldPatch: "a", newPatch: "a" })).toBe("OK");
        expect(classifyPatch({ ...kept, oldPatch: "a", newPatch: null })).toBe("DROPPED");
        expect(classifyPatch({ ...kept, oldPatch: "a", newPatch: null, absorbed: true })).toBe("ABSORBED");
        expect(classifyPatch({ ...kept, oldPatch: "a", newPatch: null, equalsReference: true })).toBe(
            "DROPPED (equals reference)"
        );
        expect(classifyPatch({ ...kept, oldPatch: null, newPatch: "b" })).toBe("ADDED");
        expect(classifyPatch({ ...kept, oldPatch: "a", newPatch: "b", equalsReference: true })).toBe(
            "CHANGED (equals reference)"
        );
        expect(classifyPatch({ ...kept, oldPatch: "a", newPatch: "b" })).toBe("CHANGED");
    });

    test("the verifier tells a kept, a lost, an absorbed and a new change apart in a real repository", () => {
        const { cwd, git } = tempRepo();
        const lines = Array.from({ length: 12 }, (_, i) => `l${i + 1}`);
        const write = (file: string, content: string[]) => fs.writeFileSync(join(cwd, file), `${content.join("\n")}\n`);
        write("file.txt", lines);
        git("add", "file.txt");
        git("commit", "-qm", "base");
        const base = git("rev-parse", "HEAD");
        write("file.txt", lines.with(1, "L2"));
        git("commit", "-qam", "change");
        const oldHead = git("rev-parse", "HEAD");
        write("extra.txt", ["new"]);
        git("add", "extra.txt");
        git("commit", "-qm", "an unexplained new file");
        const withExtra = git("rev-parse", "HEAD");
        git("checkout", "-q", "--detach", base);
        // The new base already holds the change, plus a later edit outside the patch's context.
        write("file.txt", lines.with(1, "L2").with(11, "L12"));
        git("commit", "-qam", "upstream took the change");
        const absorbingBase = git("rev-parse", "HEAD");
        const run = (newHead: string, newBase: string, reference = oldHead) =>
            verify(cwd, [
                "--branch",
                `fixture=${oldHead}..${newHead}`,
                "--old-base",
                base,
                "--new-base",
                newBase,
                "--reference",
                reference,
            ]);

        const same = run(oldHead, base);
        expect(same.exitCode, same.stderr.toString()).toBe(0);
        expect(same.stdout.toString()).toContain("OK\tfile.txt");
        const dropped = run(base, base);
        expect(dropped.exitCode, dropped.stderr.toString()).toBe(1);
        expect(dropped.stdout.toString()).toContain("DROPPED\tfile.txt");
        const droppedLikeReference = run(base, base, base);
        expect(droppedLikeReference.exitCode, droppedLikeReference.stderr.toString()).toBe(0);
        expect(droppedLikeReference.stdout.toString()).toContain("DROPPED (equals reference)\tfile.txt");
        const absorbed = run(absorbingBase, absorbingBase);
        expect(absorbed.exitCode, absorbed.stderr.toString()).toBe(0);
        expect(absorbed.stdout.toString()).toContain("ABSORBED\tfile.txt");
        const added = run(withExtra, base);
        expect(added.exitCode, added.stderr.toString()).toBe(1);
        expect(added.stdout.toString()).toContain("OK\tfile.txt");
        expect(added.stdout.toString()).toContain("ADDED\textra.txt");
    });

    test("a commit that changes only the spaces inside a string is not taken as already upstream", () => {
        const { cwd, git, base, commit } = fileRepo(stringFile("x"));
        const upstream = commit(base, stringFile("a b"), "upstream");
        const spacesDiffer = commit(base, stringFile("ab"), "spaces differ");
        const sameChange = commit(base, stringFile("a b"), "same change");
        // Positive control: plain git cherry takes the spaces-only commit as upstream.
        expect(git("cherry", upstream, spacesDiffer)).toStartWith("-");
        expect(unpickedCommits({ cwd, upstream, head: spacesDiffer })).toEqual([spacesDiffer]);
        expect(unpickedCommits({ cwd, upstream, head: sameChange })).toEqual([]);
        expect(unpickedCommits({ cwd, upstream, head: spacesDiffer, limit: base })).toEqual([spacesDiffer]);
    });

    test("a fix that is only on a PR branch is named as missing from the integration branch, a picked one is not", () => {
        const { cwd, git, base, commit } = fileRepo(stringFile("x"));
        const fixOnPr = commit(base, stringFile("fixed"), "fix(x): #1 followup - the fix a worker pushed");
        git("branch", "unified-without", base);
        git("branch", "unified-with", commit(base, stringFile("fixed"), "fix(x): #1 followup - the fix, picked"));

        const missing = behindUnified({ cwd, branch: "unified-without", refs: [fixOnPr] });
        expect(missing).toEqual([
            {
                ref: fixOnPr,
                lacking: ["f.ts"],
                conflicted: [],
                commits: [{ sha: fixOnPr, subject: "fix(x): #1 followup - the fix a worker pushed" }],
            },
        ]);
        expect(behindReport("unified-without", missing).at(-1)).toContain(
            `pick-unified.ts --branch unified-without ${fixOnPr.slice(0, 10)}`
        );
        expect(behindUnified({ cwd, branch: "unified-with", refs: [fixOnPr] })).toEqual([]);
        // A recomposed branch: unified made the same change in two commits, so no patch id matches, yet it holds it.
        git(
            "branch",
            "unified-in-two-steps",
            commit(commit(base, stringFile("fi"), "step one"), stringFile("fixed"), "step two")
        );
        expect(git("cherry", "unified-in-two-steps", fixOnPr)).toStartWith("+");
        expect(behindUnified({ cwd, branch: "unified-in-two-steps", refs: [fixOnPr] })).toEqual([]);
        // Unified changed the same line another way: the merge cannot say which side holds the other.
        git("branch", "unified-other-way", commit(base, stringFile("other"), "another change of the line"));
        expect(behindUnified({ cwd, branch: "unified-other-way", refs: [fixOnPr] })[0]).toMatchObject({
            lacking: [],
            conflicted: ["f.ts"],
        });
        expect(
            behindReport("unified-without", behindUnified({ cwd, branch: "unified-without", refs: [fixOnPr] })).at(-1)
        ).toContain(`pick-unified.ts --branch unified-without ${fixOnPr.slice(0, 10)}`);
        expect(lacksChanges(missing)).toBe(true);
        expect(lacksChanges(behindUnified({ cwd, branch: "unified-other-way", refs: [fixOnPr] }))).toBe(false);
    });

    test("a clean fix in a file that also has a conflicting change is still named as missing", () => {
        const lines = Array.from({ length: 30 }, (_, index) => `export const v${index} = ${index};`);
        const edit = (edits: Record<number, string>) =>
            `${lines.map((line, index) => edits[index] ?? line).join("\n")}\n`;
        const { cwd, git, base, commit } = fileRepo(edit({}));
        const pr = commit(
            base,
            edit({ 0: "export const v0 = 100;", 25: "export const v25 = -25;" }),
            "fix(x): #1 followup"
        );
        git("branch", "unified-other-way", commit(base, edit({ 0: "export const v0 = 200;" }), "unified's own change"));
        git(
            "branch",
            "unified-with-fix",
            commit(base, edit({ 0: "export const v0 = 200;", 25: "export const v25 = -25;" }), "picked")
        );

        expect(behindUnified({ cwd, branch: "unified-other-way", refs: [pr] })[0]).toMatchObject({
            lacking: ["f.ts"],
            conflicted: ["f.ts"],
        });
        expect(behindUnified({ cwd, branch: "unified-with-fix", refs: [pr] })[0]).toMatchObject({
            lacking: [],
            conflicted: ["f.ts"],
        });
    });

    test("the verifier calls a patch CHANGED when only the spaces inside a string literal changed", () => {
        const { cwd, git, base } = fileRepo("export const a = 1;\n");
        fs.appendFileSync(join(cwd, "f.ts"), 'export const s = "a b";\n');
        git("commit", "-qam", "old");
        const oldHead = git("rev-parse", "HEAD");
        git("checkout", "-q", "--detach", base);
        fs.appendFileSync(join(cwd, "f.ts"), 'export const s = "ab";\n');
        git("commit", "-qam", "restacked");
        const result = verify(cwd, ["--branch", `fixture=${oldHead}..HEAD`, "--old-base", base, "--new-base", base]);
        expect(result.exitCode, result.stderr.toString()).toBe(1);
        expect(result.stdout.toString()).toContain("CHANGED\tf.ts");
    });

    test("the resolver completes a rebase even when Git leaves REBASE_HEAD behind", () => {
        const { cwd, run, git } = tempRepo("resolve-same-");
        fs.writeFileSync(join(cwd, "a.ts"), "const x = [];\n");
        fs.writeFileSync(join(cwd, "b.txt"), "before\n");
        git("add", ".");
        git("commit", "-qm", "base");
        git("checkout", "-qb", "feature");
        fs.writeFileSync(join(cwd, "a.ts"), "const x=[1, 2];\n");
        fs.writeFileSync(join(cwd, "b.txt"), "after\n");
        git("commit", "-qam", "feature");
        git("checkout", "-q", "main");
        fs.writeFileSync(join(cwd, "a.ts"), "const x = [1, 2];\n");
        git("commit", "-qam", "main");
        git("checkout", "-q", "feature");
        expect(run("rebase", "--empty=stop", "--reapply-cherry-picks", "main").exitCode).toBe(1);
        const result = Bun.spawnSync(["bun", join(import.meta.dir, "resolve-same.ts"), "--cwd", cwd], {
            cwd,
            stdout: "pipe",
            stderr: "pipe",
            env: { ...process.env, GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" },
        });
        expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
        expect(result.stdout.toString()).toContain("summary: 1 files resolved");
        expect(fs.readFileSync(join(cwd, "a.ts"), "utf8")).toBe("const x = [1, 2];\n");
        expect(fs.readFileSync(join(cwd, "b.txt"), "utf8")).toBe("after\n");
    });
});

const approvalRoot = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-approval-root-")));
fs.mkdirSync(join(approvalRoot, ".claude/work/babysit"), { recursive: true });

const entry: RunEntry = {
    name: "fixture",
    cwd: approvalRoot,
};

describe("the approval monitor", () => {
    const command = (text: string, cwd = approvalRoot) => ({
        method: "execCommandApproval",
        detail: text,
        command: `/bin/zsh -lc '${text}'`,
        cwd,
    });

    test("a ritual is refused by the driver itself, never sent to the lead", async () => {
        const fed: string[] = [];
        const denied: string[] = [];
        const output = spyOn(console, "log").mockImplementation(() => {});
        let time = 0;
        const exec: typeof execTool = async (args) => {
            if (args[1] === "deny") {
                denied.push(args[args.length - 1]);
                return { success: true, exitCode: 0, stdout: "", stderr: "" };
            }

            const pendingApprovals = denied.length > 0 ? {} : { r: command("tools say 'done' --app codex") };
            return { success: true, exitCode: 0, stdout: SafeJSON.stringify({ pendingApprovals }), stderr: "" };
        };
        try {
            await watchApprovals({
                entry,
                exec,
                now: () => time,
                sleep: async (ms) => {
                    time += ms;
                },
                timeoutMs: 100,
                pollMs: 50,
                feed: (line) => fed.push(line),
            });
            expect(denied).toEqual(["r"]);
            expect(fed).toEqual([expect.stringContaining("watch deadline reached")]);
        } finally {
            output.mockRestore();
        }
    });

    test("literal rituals are denied but quoted mentions and ambiguous commands go to the lead", async () => {
        for (const text of [
            "tools say done",
            "./tools say done",
            "true; tools say done",
            "if true; then tools say done; fi",
        ]) {
            expect(ritualCommand({ command: text }), text).toBe(true);
        }
        for (const text of [
            "rg 'tools say' .claude",
            "printf '%s' 'tools say done'",
            "tools say done > out.txt",
            "printf x\\; tools say",
        ]) {
            expect(ritualCommand({ command: text }), text).toBe(false);
        }

        let time = 0;
        const denied: string[] = [];
        const feed: string[] = [];
        const exec: typeof execTool = async (args) => {
            if (args[1] === "deny") {
                denied.push(args[args.length - 1]);
                return { success: true, exitCode: 0, stdout: "", stderr: "" };
            }
            if (args[1] === "approve") {
                throw new Error("manual-only monitor must not approve");
            }
            const pendingApprovals = {
                search: {
                    method: "execCommandApproval",
                    command: "rg 'tools say' .claude",
                    detail: "search ritual docs",
                    cwd: entry.cwd,
                },
                ...(denied.length
                    ? {}
                    : {
                          ritual: {
                              method: "execCommandApproval",
                              command: "tools say done",
                              detail: "ritual",
                              cwd: entry.cwd,
                          },
                      }),
            };
            return { success: true, exitCode: 0, stdout: SafeJSON.stringify({ pendingApprovals }), stderr: "" };
        };
        await watchApprovals({
            entry,
            exec,
            now: () => time,
            sleep: async (ms) => {
                time += ms;
            },
            timeoutMs: 250,
            pollMs: 50,
            feed: (line) => feed.push(line),
            remindAfterMs: 100,
        });
        expect(denied).toEqual(["ritual"]);
        expect(feed.some((line) => line.includes("NEEDS LEAD #search"))).toBe(true);
        expect(feed.some((line) => line.includes("STILL WAITING #search"))).toBe(true);
    });

    test("a waiting request repeats and is never approved", async () => {
        const fed: string[] = [];
        const output = spyOn(console, "log").mockImplementation(() => {});
        let time = 0;
        const approved: string[] = [];
        const exec: typeof execTool = async (args) => {
            if (args[1] === "approve") {
                approved.push(args[args.length - 1]);
                return { success: true, exitCode: 0, stdout: "", stderr: "" };
            }

            const pendingApprovals = approved.length > 0 ? {} : { w: command("./tools ts skeleton src/a.ts") };
            return { success: true, exitCode: 0, stdout: SafeJSON.stringify({ pendingApprovals }), stderr: "" };
        };
        try {
            await watchApprovals({
                entry,
                exec,
                now: () => time,
                sleep: async (ms) => {
                    time += ms;
                },
                timeoutMs: 600,
                pollMs: 50,
                feed: (line) => fed.push(line),
                remindAfterMs: 150,
                remindEveryMs: 1000,
            });
            expect(fed[0]).toContain("NEEDS LEAD #w");
            expect(fed.filter((line) => line.includes("STILL WAITING #w"))).toHaveLength(1);
            expect(approved).toEqual([]);
            expect(fed[0]).toContain("sandbox authority unavailable; manual approval required");
        } finally {
            output.mockRestore();
        }
    });
});

describe("approval denial", () => {
    const request = (command: string) => ({
        method: "execCommandApproval",
        command,
        detail: command,
        cwd: approvalRoot,
    });

    test("failed, timed-out and thrown denial escalates and repeats instead of disappearing", async () => {
        let time = 0;
        let attempts = 0;
        const feed: string[] = [];
        const exec: typeof execTool = async (args) => {
            if (args[1] === "deny") {
                attempts++;
                if (attempts === 1) {
                    throw new Error("failed");
                }
                return { success: attempts === 2, timedOut: attempts === 2, exitCode: 1, stdout: "", stderr: "failed" };
            }
            return {
                success: true,
                exitCode: 0,
                stdout: SafeJSON.stringify({ pendingApprovals: { r: request("tools say done") } }),
                stderr: "",
            };
        };
        await watchApprovals({
            entry,
            exec,
            now: () => time,
            sleep: async (ms) => {
                time += ms;
            },
            timeoutMs: 500,
            pollMs: 50,
            feed: (line) => feed.push(line),
            remindAfterMs: 100,
        });
        expect(attempts).toBe(3);
        expect(feed.some((line) => line.includes("NEEDS LEAD #r") && line.includes("denial failed"))).toBe(true);
        expect(feed.some((line) => line.includes("STILL WAITING #r"))).toBe(true);
    });
});

describe("read-only chains", () => {
    test("separators inside quotes do not split a command", () => {
        expect(chainSegments("rg 'a;b|c' src && pwd")).toEqual(["rg 'a;b|c' src", "pwd"]);
        expect(chainSegments("echo 'x > y'")).toEqual(["echo 'x > y'"]);
        expect(chainSegments("cat a 2>&1")).toBeNull();
    });
});

describe("integrate's gates", () => {
    test("run every guard of the pre-push hook with the same arguments", () => {
        const hook = fs.readFileSync(join(import.meta.dir, "../../../../.githooks/pre-push"), "utf8");
        const fromHook = [...hook.matchAll(/^run_guard (\S+) (.+)$/gm)].map((m) => [m[1], ...m[2].trim().split(/\s+/)]);
        expect(fromHook.length).toBeGreaterThan(5);
        expect(PRE_PUSH_GUARDS).toEqual([
            ["lint:dashboard", "bun", "run", "lint:dashboard"],
            ["typecheck", "bun", "run", "typecheck", "--prefer-tsc-rs"],
            ...fromHook,
        ]);
    });
});

describe("launch deadlines", () => {
    test("a command past its deadline is stopped and says so, a quick one answers as it is", () => {
        const stuck = launch(["sleep", "30"], { timeoutMs: 200 });
        expect(stuck.code).toBe(DEADLINE_EXIT);
        expect(stuck.out).toContain("sleep 30 passed its 0 s deadline and was stopped");

        const quick = launch(["sh", "-c", "echo out; echo err >&2; exit 3"], { timeoutMs: 10_000 });
        expect(quick).toEqual({ code: 3, stdout: "out\n", out: "out\nerr\n" });
    });
});

test("manual-only driver does not accept even trusted commands or file changes", async () => {
    let time = 0;
    let approvals = 0;
    const feed: string[] = [];
    const requests = {
        read: { method: "item/commandExecution/requestApproval", detail: "cat a", command: "cat a", cwd: entry.cwd },
        edit: { method: "item/fileChange/requestApproval", detail: "edit src/a.ts", paths: ["src/a.ts"] },
        escalation: {
            method: "item/commandExecution/requestApproval",
            detail: "escalate",
            command: "cat a",
            cwd: entry.cwd,
            additionalPermissions: { network: { enabled: true } },
        },
    };
    const exec: typeof execTool = async (args) => {
        if (args[1] === "approve") {
            approvals++;
        }
        return {
            success: true,
            exitCode: 0,
            stderr: "",
            stdout: SafeJSON.stringify({ writePolicy: "ask", sandbox: "workspace-write", pendingApprovals: requests }),
        };
    };
    await watchApprovals({
        entry,
        exec,
        now: () => time,
        sleep: async (ms) => {
            time += ms;
        },
        timeoutMs: 250,
        pollMs: 50,
        feed: (line) => feed.push(line),
        remindAfterMs: 100,
    });
    expect(approvals).toBe(0);
    expect(feed.filter((line) => line.includes("NEEDS LEAD #"))).toHaveLength(3);
    expect(
        feed.filter((line) => line.includes("sandbox authority unavailable; manual approval required"))
    ).toHaveLength(6);
    expect(feed.filter((line) => line.includes("STILL WAITING #"))).toHaveLength(3);
});

test("full access worker is not accepted by the driver", async () => {
    const feed: string[] = [];
    let calls = 0;
    const exec: typeof execTool = async () => {
        calls++;
        return {
            success: true,
            exitCode: 0,
            stderr: "",
            stdout: SafeJSON.stringify({ writePolicy: "full", sandbox: "danger-full-access", pendingApprovals: {} }),
        };
    };
    await watchApprovals({ entry, exec, feed: (line) => feed.push(line) });
    expect(calls).toBe(1);
    expect(feed).toEqual([expect.stringContaining("not an ask/workspace-write worker; driver stopped")]);
});

test("monitor drains large stderr, preserves its label, and returns failures", async () => {
    const output: string[] = [];
    const log = spyOn(console, "log").mockImplementation((text) => output.push(String(text)));
    try {
        const worker = {
            backend: "codex" as const,
            name: "fixture",
            label: "codex:fixture",
            lastAt: 0,
            running: true,
            stallSaid: false,
            hiddenTools: 0,
            seen: new Set<string>(),
            seenTurn: -1,
        };
        const code = await pump(
            worker,
            [
                process.execPath,
                "-e",
                'await Bun.write(Bun.stderr, "diagnostic ".repeat(100000)); console.log("✔ done"); process.exit(7)',
            ],
            2000
        );
        expect(code).toBe(7);
        expect(output.some((line) => line.startsWith("[codex:fixture] stderr: diagnostic"))).toBe(true);
        expect(output.some((line) => line.includes("✔ done"))).toBe(true);
        const expired = await pump(worker, [process.execPath, "-e", "setInterval(() => {}, 1000)"], 50);
        expect(expired).toBe(124);
    } finally {
        log.mockRestore();
    }
});

test("the free-space override never probes the filesystem", async () => {
    const argv = process.argv;
    const probe = spyOn(fs, "statfsSync").mockImplementation(() => {
        throw new Error("probe must not run");
    });
    process.argv = [process.execPath, "mode.ts", "--free-gb", "4", "--json"];
    try {
        await import("./mode");
        expect(probe).not.toHaveBeenCalled();
    } finally {
        process.argv = argv;
        probe.mockRestore();
    }
});

test("babysit control scripts use checkout-local executors", () => {
    const approval = fs.readFileSync(join(import.meta.dir, "approve-codex.ts"), "utf8");
    const watch = fs.readFileSync(join(import.meta.dir, "watch-workers.ts"), "utf8");
    expect(approval).not.toContain('Bun.spawnSync(["tools"');
    expect(approval).toContain("exec = execTool");
    expect(watch).not.toContain('["tools"');
    expect(watch).toContain("toolsEntrypoint()");
    // A run card for another repository points run.main at a checkout with no ./tools (2026-10-14, GenesisPlayground).
    for (const name of ["steer.ts", "wait-turn.ts"]) {
        const source = fs.readFileSync(join(import.meta.dir, name), "utf8");
        expect(source).not.toContain('"./tools"');
        expect(source).toContain(name === "steer.ts" ? 'await execTool(["codex", "steer"' : "toolsEntrypoint()");
    }
    expect(toolsEntrypoint()).toBe(join(import.meta.dir, "../../../../tools"));
});

describe("merge-prep version conflicts", () => {
    const manifest = (version: string) => `{\n    "name": "genesis-tools",\n    "version": "${version}"\n}\n`;

    test("a git call past its deadline throws, so a stuck child cannot hold the resolver", () => {
        const started = Date.now();
        expect(() => spawnGit(["-c", "alias.hang=!sleep 5", "hang"], { timeoutMs: 300 })).toThrow(
            "git hang did not finish within 0.3 s and was stopped"
        );
        expect(Date.now() - started).toBeLessThan(4_000);
    });

    test("prepGit turns off hooks set in config, which ignore core.hooksPath", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-hooks-"));
        const git = prepGit(dir);
        const marker = join(dir, "hook-ran");

        git(["init", "-q"]);
        fs.appendFileSync(
            join(dir, ".git", "config"),
            `[hook "genesis-tools-pre-commit"]\n\tcommand = touch ${marker}\n\tevent = pre-commit\n`
        );
        fs.writeFileSync(join(dir, "a"), "a\n");
        git(["add", "a"]);
        expect(git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "m"]).code).toBe(0);
        expect(fs.existsSync(marker)).toBe(false);

        // Positive control: the same commit without the switches runs the hook.
        fs.writeFileSync(join(dir, "a"), "b\n");
        Bun.spawnSync(["git", "-C", dir, "add", "a"], { env: process.env });
        Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "n"], {
            env: process.env,
        });
        expect(fs.existsSync(marker)).toBe(true);
    });

    test("the higher version wins on either side, numerically", () => {
        expect(higherVersionSide(manifest("1.0.96"), manifest("1.0.82"))).toBe("--ours");
        expect(higherVersionSide(manifest("1.0.82"), manifest("1.0.96"))).toBe("--theirs");
        expect(higherVersionSide(manifest("1.0.100"), manifest("1.0.99"))).toBe("--ours");
    });

    test("a version-only conflict resolves to the higher version; a code conflict is left alone", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-versions-"));
        const git = prepGit(dir);
        const file = "plugins/genesis-tools/.claude-plugin/plugin.json";
        const write = (path: string, text: string) => {
            fs.mkdirSync(join(dir, path, ".."), { recursive: true });
            fs.writeFileSync(join(dir, path), text);
        };
        const commit = (message: string) => {
            git(["add", "-A"]);
            git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", message]);
        };

        git(["init", "-q", "-b", "main"]);
        const mergedManifest = (version: string, skills: string) =>
            SafeJSON.stringify(
                { version, name: "fixture", description: "fixture", commands: [], hooks: {}, skills },
                null,
                4
            ) + "\n";
        write(file, mergedManifest("1.0.80", "./old-skills/"));
        write("src/a.ts", "export const a = 1;\n");
        commit("base");
        git(["checkout", "-qb", "child"]);
        write(file, mergedManifest("1.0.81", "./new-skills/"));
        commit("child bump");
        git(["checkout", "-q", "main"]);
        write(file, mergedManifest("1.0.96", "./old-skills/"));
        commit("main bump");

        expect(git(["cherry-pick", "child"]).code).not.toBe(0);
        expect(resolveVersionConflicts(git, conflictedFiles(git))).toBe(true);
        expect(fs.readFileSync(join(dir, file), "utf8")).toContain('"1.0.96"');
        expect(fs.readFileSync(join(dir, file), "utf8")).toContain('"./new-skills/"');
        git(["cherry-pick", "--skip"]);

        git(["checkout", "-qb", "code", "child"]);
        write("src/a.ts", "export const a = 2;\n");
        commit("code change");
        git(["checkout", "-q", "main"]);
        write("src/a.ts", "export const a = 3;\n");
        commit("main code change");

        expect(git(["cherry-pick", "code"]).code).not.toBe(0);
        const conflicted = conflictedFiles(git);
        expect(conflicted).toContain("src/a.ts");
        expect(resolveVersionConflicts(git, conflicted)).toBe(false);
        expect(fs.readFileSync(join(dir, "src/a.ts"), "utf8")).toContain("<<<<<<<");
    });
});

test("the probe for another repository's push fails only on a hit in a line the push adds", () => {
    // The probe's hit list: two files, one hit each (the matched text is fixture filler).
    const probe = ["✗ placeholder-check: 2 line(s)", "    docs/OLD.md:4:filler", "    src/a.swift:12:filler"].join(
        "\n"
    );
    // A diff that adds lines 10-13 of src/a.swift and line 9 of docs/OLD.md.
    const diff = [
        "diff --git a/src/a.swift b/src/a.swift",
        "+++ b/src/a.swift",
        "@@ -9,0 +10,4 @@ func f() {",
        "+line",
        "diff --git a/docs/OLD.md b/docs/OLD.md",
        "+++ b/docs/OLD.md",
        "@@ -9 +9 @@",
        "+line",
    ].join("\n");
    expect(hitsInAddedLines(probe, diff)).toEqual(["src/a.swift:12"]);
    // The same hits with a diff that adds nothing near them: an older hit does not block the push.
    expect(hitsInAddedLines(probe, "+++ b/src/a.swift\n@@ -1,0 +2,3 @@\n+x")).toEqual([]);
});

test("a run card for another repository supplies its own verify bullets", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "babysit-run-"));
    fs.writeFileSync(
        join(dir, "run.json"),
        SafeJSON.stringify({ repo: "owner/other", verify: ["swift typecheck only"] })
    );
    expect(loadRun(dir).verify).toEqual(["swift typecheck only"]);
    // No list (or a list that is not all strings): fill-brief falls back to this repository's commands.
    fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "owner/other", verify: [1] }));
    expect(loadRun(dir).verify).toBeUndefined();
});
describe("independent review brief", () => {
    test("every PR reference in the brief is the one PR", () => {
        for (const postMerge of [false, true]) {
            const text = reviewBrief({
                pr: 498,
                title: "fixture title",
                wt: "/fixture/wt",
                base: "master",
                scratch: "/fixture/scratch",
                postMerge,
                swift: true,
            });
            const numbers = [...text.matchAll(/(?:#|gh pr (?:view|diff) |review )(\d+)|\/(\d+)-review\.md/g)].map(
                (m) => m[1] ?? m[2]
            );
            expect(numbers.length).toBeGreaterThanOrEqual(3);
            expect(new Set(numbers)).toEqual(new Set(["498"]));
            expect(text).toContain(
                postMerge
                    ? "git diff --no-textconv --no-ext-diff origin/master HEAD -- <path>"
                    : "git diff --no-textconv --no-ext-diff origin/master...HEAD"
            );
            expect(text).not.toContain("gh pr");
            expect(text).not.toContain("tools github");
        }
    });

    test("a delegate brief carries the diff manifest and the review contract, and never asks for whole files", () => {
        const input = { pr: 498, title: "t", wt: "/w", base: "master", scratch: "/s", postMerge: false, swift: false };
        const manifest = {
            base: "abc1234",
            head: "def5678",
            files: [
                { path: "src/a.ts", added: 10, deleted: 2 },
                { path: "src/b.ts", added: 1, deleted: 1 },
            ],
            added: 11,
            deleted: 3,
        };
        const text = reviewBrief({ ...input, delegate: { manifest, effort: "high" } });
        expect(text).toContain("Files to review (2, +11 -3):");
        expect(text).toContain("git diff --no-textconv --no-ext-diff abc1234...def5678 -- <path>");
        expect(text).toContain("Read every hunk of every file in the manifest.");
        expect(text).toContain("Open the callers and the tests of every changed function.");
        expect(text).toContain("Files reviewed: <n> of <N>");
        expect(text).not.toContain("read the touched files in full");
        expect(reviewBrief(input)).not.toContain("Files to review (");
    });

    test("a fresh PR's brief says the bots review next to it, not that they found nothing", () => {
        const input = { pr: 498, title: "t", wt: "/w", base: "master", scratch: "/s", postMerge: false, swift: false };
        const fresh = reviewBrief({ ...input, fresh: true });
        expect(fresh).toContain("was just opened");
        expect(fresh).not.toContain("found nothing more");
        expect(fresh).not.toContain("already answered");
        expect(reviewBrief(input)).toContain("found nothing more");
    });

    test("the reviewer starts in --mode review against the PR base, and the brief leaves depth to its contract", () => {
        const input = {
            pr: 498,
            title: "t",
            wt: "/w",
            base: "feat/parent",
            scratch: "/s",
            postMerge: false,
            swift: false,
        };
        expect(reviewBrief(input)).not.toContain("A finding without evidence is a guess");
        expect(reviewBrief(input)).toContain("`Files reviewed` and `Not reviewed` lines");

        expect(
            reviewSpawnCommand({ pr: 498, wt: "/w", base: "feat/parent", briefPath: "/run/steer-review-498.md" })
        ).toBe(
            "tools codex spawn --mode review --pr 498 --base origin/feat/parent --name bs-498-review --model gpt-6.2-sol --write ask --cwd /w --label 'babysit pr498 review' --prompt-file /run/steer-review-498.md"
        );
        expect(
            reviewSpawnCommand({
                pr: 498,
                wt: "/w",
                base: "master",
                briefPath: "/b.md",
                postMerge: { baseSha: "abc123", files: ["src/a.ts", "src/b.ts"] },
            })
        ).toContain("--mode review --pr 498 --base abc123 --paths src/a.ts src/b.ts --name bs-498-review");
    });

    test("every value of the spawn line stays one literal shell word: spaces and $(...) in names do not split or run", () => {
        const command = reviewSpawnCommand({
            pr: 498,
            wt: "/tmp/my wt",
            base: "feat/$(id)",
            briefPath: "/run/brief file.md",
            postMerge: { baseSha: "abc123", files: ["src/my file.ts", "$(touch /tmp/review-probe).ts"] },
        });
        expect(command).toContain("--paths 'src/my file.ts' '$(touch /tmp/review-probe).ts' --name");
        expect(command).toContain("--cwd '/tmp/my wt'");
        expect(command).toContain("--prompt-file '/run/brief file.md'");

        // The shell itself reads it back as the intended argv, without running the substitution.
        const parsed = Bun.spawnSync(["sh", "-c", `printf '%s\\n' ${command}`], { env: process.env, stdout: "pipe" });
        const argv = parsed.stdout.toString().trimEnd().split("\n");
        expect(argv).toContain("src/my file.ts");
        expect(argv).toContain("$(touch /tmp/review-probe).ts");
        expect(argv).toContain("/tmp/my wt");
        expect(argv[argv.indexOf("--label") + 1]).toBe("babysit pr498 review");
        expect(reviewSpawnCommand({ pr: 498, wt: "/w", base: "feat/$(id)", briefPath: "/b.md" })).toContain(
            "--base 'origin/feat/$(id)'"
        );
    });
});
describe("planted-regression summary", () => {
    test("reads bun counts and the XCTest total, and says so when there is none", () => {
        expect(summarize("x\n 53 pass\n 3 fail\nRan 56 tests")).toBe("53 pass 3 fail");
        expect(
            summarize(
                "Executed 2 tests, with 1 failure (0 unexpected) in 0.1 (0.1) seconds\nExecuted 158 tests, with 0 failures (0 unexpected) in 10.1 (10.2) seconds"
            )
        ).toBe("Executed 158 tests, with 0 failures (0 unexpected) in 10.1 (10.2) seconds");
        expect(summarize("bun test v1.4.2")).toBe("no test count");
    });
});

// d9687720a (2026-10-14): an inline resolver returned any string pick as text, so ["ours", "ours"] wrote the word
// `ours` into both plugin manifests and the plugin did not load for 12 hours.
describe("conflict resolution helper", () => {
    const two = [
        "{\n",
        "<<<<<<< HEAD\n",
        '    "version": "1.0.101",\n',
        "=======\n",
        '    "version": "1.0.99",\n',
        ">>>>>>> pick\n",
        '    "name": "genesis-tools",\n',
        "<<<<<<< HEAD\n",
        '    "a": 1\n',
        "||||||| base\n",
        '    "a": 0\n',
        "=======\n",
        '    "a": 2\n',
        ">>>>>>> pick\n",
        "}\n",
    ].join("");
    const picks = (...sides: Array<"ours" | "theirs" | "both" | "base">): ConflictPick[] =>
        sides.map((side) => ({ side }));

    test("a pick is a side or explicit text, so a side's name is never written into the file", () => {
        expect(resolveConflictText(two, picks("ours", "theirs"))).toBe(
            '{\n    "version": "1.0.101",\n    "name": "genesis-tools",\n    "a": 2\n}\n'
        );
        expect(resolveConflictText(two, picks("theirs", "base"))).toBe(
            '{\n    "version": "1.0.99",\n    "name": "genesis-tools",\n    "a": 0\n}\n'
        );
        expect(resolveConflictText(two, [{ text: "" }, { side: "ours" }])).toBe(
            '{\n    "name": "genesis-tools",\n    "a": 1\n}\n'
        );
        // The d9687720a call, made the way its untyped inline script made it.
        expect(() => Reflect.apply(resolveConflictText, null, [two, ["ours", "ours"]])).toThrow("never a bare string");
    });

    test("one pick per block, every block closed, and base only from the diff3 form", () => {
        expect(() => resolveConflictText(two, picks("ours"))).toThrow("conflict block 2 has no pick (1 given)");
        expect(() => resolveConflictText(two, picks("ours", "ours", "ours"))).toThrow(
            "3 pick(s) for 2 conflict block(s)"
        );
        expect(() => resolveConflictText("<<<<<<< HEAD\na\n=======\n", picks("ours"))).toThrow("is not closed");
        expect(() => resolveConflictText(two, picks("base", "ours"))).toThrow("conflict block 1 has no base section");
        expect(resolveConflictText(two, picks("both", "ours"))).toContain('"1.0.101",\n    "version": "1.0.99",\n');
    });

    test("the check names a conflict marker left and a JSON file that does not parse, and nothing else", () => {
        const files: Record<string, string> = {
            "src/a.ts": "export const a = 1;\n<<<<<<< HEAD\n",
            ".claude-plugin/marketplace.json": '{\nours    "description": "Skills"\n}\n',
            "plugins/p/.claude-plugin/plugin.json": '{ "version": "1.0.101" }\n',
            "docs/a.md": "Title\n=======\n",
        };

        expect(resolutionProblems(Object.keys(files), (file) => files[file] ?? "")).toEqual([
            "src/a.ts:2: conflict marker left",
            expect.stringContaining(".claude-plugin/marketplace.json: JSON Parse error"),
        ]);
    });

    test("the version resolver refuses a side whose manifest does not parse", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-broken-manifest-"));
        const git = prepGit(dir);
        const file = ".claude-plugin/marketplace.json";
        const manifest = (version: string) => `{\n    "name": "genesis-tools",\n    "version": "${version}"\n}\n`;
        const commit = (text: string, message: string) => {
            fs.mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
            fs.writeFileSync(join(dir, file), text);
            git(["add", "-A"]);
            git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", message]);
        };

        git(["init", "-q", "-b", "main"]);
        commit(manifest("1.0.80"), "base");
        git(["checkout", "-qb", "child"]);
        commit(manifest("1.0.81"), "child bump");
        git(["checkout", "-q", "main"]);
        // The higher version is on the side that already carries the stray word, as unified did after d9687720a.
        commit(manifest("1.0.96").replace('    "name"', 'ours    "name"'), "broken bump");

        expect(git(["cherry-pick", "child"]).code).not.toBe(0);
        expect(resolveVersionConflicts(git, conflictedFiles(git))).toBe(false);
        git(["cherry-pick", "--abort"]);
    });
});

test("pending listing continues past invalid JSON and nonobject status", async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "babysit-pending-status-"));
    const runPath = join(dir, "run.json");
    fs.writeFileSync(
        runPath,
        SafeJSON.stringify({
            prs: [
                { ...entry, name: "bad-json" },
                { ...entry, name: "not-object" },
                { ...entry, name: "bad-pending" },
                { ...entry, name: "good" },
            ],
        })
    );
    const messages: string[] = [];
    const output = spyOn(console, "log").mockImplementation((line) => messages.push(String(line)));
    const exec: typeof execTool = async (args) => {
        const stdout =
            args[3] === "bad-json"
                ? "not json"
                : args[3] === "not-object"
                  ? "null"
                  : args[3] === "bad-pending"
                    ? '{"pendingApprovals":[]}'
                    : SafeJSON.stringify({
                          pendingApprovals: {
                              broken: null,
                              r: {
                                  method: "execCommandApproval",
                                  command: "cat a",
                                  cwd: entry.cwd,
                                  detail: `good request ${"x".repeat(300)} end`,
                              },
                          },
                      });
        return { success: true, exitCode: 0, stdout, stderr: "" };
    };
    try {
        await listPending({ runPath, exec });
        expect(messages.some((line) => line.includes("bad-json: invalid status JSON"))).toBe(true);
        expect(messages.some((line) => line.includes("not-object: invalid status JSON"))).toBe(true);
        expect(messages.some((line) => line.includes("bad-pending: invalid status JSON"))).toBe(true);
        expect(messages.some((line) => line.includes("good #broken: invalid approval request"))).toBe(true);
        expect(
            messages.some((line) => line.includes("good #r NEEDS LEAD") && line.endsWith(`${"x".repeat(300)} end`))
        ).toBe(true);
        expect(messages.at(-1)).toBe("1 waiting request(s) across 4 worker(s)");
    } finally {
        output.mockRestore();
    }
});

test("malformed successful status is bounded and reported, while valid status resets the failure count", async () => {
    let time = 0;
    let calls = 0;
    const feed: string[] = [];
    const output = spyOn(console, "error").mockImplementation(() => {});
    const exec: typeof execTool = async () => {
        calls++;
        const stdout = calls % 2 ? "not json" : "null";
        return { success: true, exitCode: 0, stdout, stderr: "" };
    };
    try {
        await watchApprovals({
            entry,
            exec,
            now: () => time,
            sleep: async (ms) => {
                time += ms;
            },
            timeoutMs: 1_000,
            pollMs: 5,
            feed: (line) => feed.push(line),
        });
        expect(calls).toBe(10);
        expect(feed).toEqual([expect.stringContaining("status failed 10 times in a row")]);

        time = 0;
        calls = 0;
        feed.length = 0;
        const recovered: typeof execTool = async () => {
            calls++;
            const stdout = calls <= 9 ? "not json" : calls === 10 ? "{}" : calls <= 19 ? "null" : '{"status":"closed"}';
            return { success: true, exitCode: 0, stdout, stderr: "" };
        };
        await watchApprovals({
            entry,
            exec: recovered,
            now: () => time,
            sleep: async (ms) => {
                time += ms;
            },
            timeoutMs: 1_000,
            pollMs: 5,
            feed: (line) => feed.push(line),
        });
        expect(calls).toBe(20);
        expect(feed).toEqual([]);
    } finally {
        output.mockRestore();
    }
});

test("lead notices escape untrusted fields without truncation or automatic approval", async () => {
    const newline = String.fromCharCode(10);
    const escapeCharacter = String.fromCharCode(27);
    const bidi = String.fromCharCode(0x202e);
    const invisible = String.fromCodePoint(0x061c, 0x180e, 0x2060, 0x2065, 0x206f, 0xe0000, 0xe007f);
    const visible = String.fromCodePoint(0x00e9, 0x1f600);
    const id = `request${newline}FORGED${invisible}`;
    const detail = `normal${visible}\\path${newline}FORGED${escapeCharacter}[2J${bidi}${invisible}end ${"x".repeat(300)}`;
    const feed: string[] = [];
    const output = spyOn(console, "log").mockImplementation(() => {});
    const errors = spyOn(console, "error").mockImplementation(() => {});
    let time = 0;
    const exec: typeof execTool = async (args) => {
        if (args[1] === "approve" || args[1] === "deny") {
            throw new Error("an ambiguous request must remain manual");
        }
        return {
            success: true,
            exitCode: 0,
            stdout: SafeJSON.stringify({
                pendingApprovals: { [id]: { method: "execCommandApproval", command: "cat a", detail } },
            }),
            stderr: "",
        };
    };
    try {
        await watchApprovals({
            entry,
            exec,
            now: () => time,
            sleep: async (ms) => {
                time += ms;
            },
            timeoutMs: 60,
            pollMs: 20,
            feed: (line) => feed.push(line),
        });
        expect(feed).toHaveLength(2);
        expect(feed[1]).toContain("watch deadline reached");
        const escaped = "\\u061c\\u180e\\u2060\\u2065\\u206f\\u{e0000}\\u{e007f}";
        expect(feed[0]).toContain(`request\\u000aFORGED${escaped} (escaped identifier)`);
        expect(feed[0]).toContain("[escaped detail, not a pasteable command]");
        expect(feed[0]).toContain(`normal${visible}\\\\path\\u000aFORGED\\u001b[2J\\u202e${escaped}end`);
        expect(feed[0]).toEndWith("x".repeat(300));
        expect(feed[0]).not.toContain(newline);
        expect(feed[0]).not.toContain(escapeCharacter);
        expect(feed[0]).not.toContain(bidi);
    } finally {
        output.mockRestore();
        errors.mockRestore();
    }
});

test("malformed nested requests are reported without hiding valid requests", async () => {
    const badValues: unknown[] = [null, 4, [], { detail: { toString: 0 } }];
    const output = spyOn(console, "log").mockImplementation(() => {});
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
        for (const bad of badValues) {
            let time = 0;
            let calls = 0;
            const feed: string[] = [];
            const exec: typeof execTool = async (args) => {
                if (args[1] !== "status") {
                    throw new Error("requests must remain manual");
                }
                calls++;
                const pendingApprovals = {
                    broken: bad,
                    good: { method: "execCommandApproval", command: "cat a", detail: "normal command" },
                };
                return {
                    success: true,
                    exitCode: 0,
                    stdout: SafeJSON.stringify(calls === 2 ? { status: "closed" } : { pendingApprovals }),
                    stderr: "",
                };
            };
            await watchApprovals({
                entry,
                exec,
                now: () => time,
                sleep: async (ms) => {
                    time += ms;
                },
                timeoutMs: 1_000,
                pollMs: 5,
                feed: (line) => feed.push(line),
            });
            expect(
                feed.some((line) => line.includes("NEEDS LEAD #broken") && line.includes("invalid approval request"))
            ).toBe(true);
            expect(feed.some((line) => line.includes("NEEDS LEAD #good") && line.includes("normal command"))).toBe(
                true
            );
        }
        let time = 0;
        let calls = 0;
        const feed: string[] = [];
        const corrected: typeof execTool = async (args) => {
            if (args[1] !== "status") {
                throw new Error("the watcher must not approve");
            }
            calls++;
            const value =
                calls === 1
                    ? { pendingApprovals: { r: null } }
                    : calls === 2
                      ? { pendingApprovals: { r: { command: "cat a", detail: "corrected request" } } }
                      : { status: "closed" };
            return { success: true, exitCode: 0, stdout: SafeJSON.stringify(value), stderr: "" };
        };
        await watchApprovals({
            entry,
            exec: corrected,
            now: () => time,
            sleep: async (ms) => {
                time += ms;
            },
            timeoutMs: 1_000,
            pollMs: 5,
            feed: (line) => feed.push(line),
        });
        expect(feed.some((line) => line.includes("invalid approval request"))).toBe(true);
        expect(feed.some((line) => line.includes("corrected request"))).toBe(true);
        time = 0;
        calls = 0;
        feed.length = 0;
        const exec: typeof execTool = async (args) => {
            if (args[1] !== "status") {
                throw new Error("the watcher must not approve");
            }
            calls++;
            const value =
                calls <= 9 || (calls > 10 && calls <= 19)
                    ? { pendingApprovals: [] }
                    : calls === 10
                      ? {}
                      : { status: "closed" };
            return { success: true, exitCode: 0, stdout: SafeJSON.stringify(value), stderr: "" };
        };
        await watchApprovals({
            entry,
            exec,
            now: () => time,
            sleep: async (ms) => {
                time += ms;
            },
            timeoutMs: 1_000,
            pollMs: 5,
            feed: (line) => feed.push(line),
        });
        expect(calls).toBe(20);
        expect(feed).toEqual([]);
    } finally {
        output.mockRestore();
        errors.mockRestore();
    }
});

test("failed workers and the safety deadline notify the lead and stop", async () => {
    const output = spyOn(console, "log").mockImplementation(() => {});
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
        let time = 0;
        let calls = 0;
        const feed: string[] = [];
        const failed: typeof execTool = async (args) => {
            if (args[1] !== "status") {
                throw new Error("failed workers must not be approved");
            }
            calls++;
            return {
                success: true,
                exitCode: 0,
                stdout: '{"status":"failed","pendingApprovals":{"r":{"detail":"pending"}}}',
                stderr: "",
            };
        };
        await watchApprovals({
            entry,
            exec: failed,
            now: () => time,
            sleep: async (ms) => {
                time += ms;
            },
            timeoutMs: 100,
            pollMs: 5,
            feed: (line) => feed.push(line),
        });
        expect(calls).toBe(1);
        expect(feed).toEqual([expect.stringContaining("failed; driver stopped")]);

        time = 0;
        calls = 0;
        feed.length = 0;
        const active: typeof execTool = async (args) => {
            if (args[1] !== "status") {
                throw new Error("the watcher must not approve");
            }
            calls++;
            return { success: true, exitCode: 0, stdout: "{}", stderr: "" };
        };
        await watchApprovals({
            entry,
            exec: active,
            now: () => time,
            sleep: async (ms) => {
                time += ms;
            },
            timeoutMs: 15,
            pollMs: 5,
            feed: (line) => feed.push(line),
        });
        expect(calls).toBe(3);
        expect(feed).toEqual([expect.stringContaining("watch deadline reached")]);
    } finally {
        output.mockRestore();
        errors.mockRestore();
    }
});

test("pending listing isolates malformed detail and escapes names, ids and full detail", async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "babysit-pending-escaped-"));
    const runPath = join(dir, "run.json");
    const newline = String.fromCharCode(10);
    const escapeCharacter = String.fromCharCode(27);
    const bidi = String.fromCharCode(0x202e);
    const invisible = String.fromCodePoint(0x061c, 0x180e, 0x2060, 0x2065, 0x206f, 0xe0000, 0xe007f);
    const name = `worker${newline}FORGED${invisible}`;
    const id = `r${newline}FORGED${invisible}`;
    fs.writeFileSync(runPath, SafeJSON.stringify({ prs: [{ ...entry, name }] }));
    const messages: string[] = [];
    const output = spyOn(console, "log").mockImplementation((line) => messages.push(String(line)));
    const exec: typeof execTool = async () => ({
        success: true,
        exitCode: 0,
        stderr: "",
        stdout: SafeJSON.stringify({
            pendingApprovals: {
                broken: { detail: { toString: 0 } },
                [id]: { detail: `plain\\path${newline}${escapeCharacter}${bidi}${invisible}end ${"x".repeat(300)}` },
            },
        }),
    });
    try {
        await listPending({ runPath, exec });
        const escaped = "\\u061c\\u180e\\u2060\\u2065\\u206f\\u{e0000}\\u{e007f}";
        expect(
            messages.some((line) => line.includes(`worker\\u000aFORGED${escaped} #broken: invalid approval request`))
        ).toBe(true);
        expect(
            messages.some(
                (line) =>
                    line.includes(`worker\\u000aFORGED${escaped} #r\\u000aFORGED${escaped} NEEDS LEAD`) &&
                    line.includes("[escaped detail, not a pasteable command]") &&
                    line.includes(`plain\\\\path\\u000a\\u001b\\u202e${escaped}end`) &&
                    line.endsWith("x".repeat(300))
            )
        ).toBe(true);
        expect(
            messages.every((line) => !line.includes(newline) && !line.includes(escapeCharacter) && !line.includes(bidi))
        ).toBe(true);
        expect(messages.at(-1)).toBe("1 waiting request(s) across 1 worker(s)");
    } finally {
        output.mockRestore();
    }
});

test("a status that keeps failing names the exit and the output, then hands over to the lead", async () => {
    const messages: string[] = [];
    const output = spyOn(console, "log").mockImplementation((value) => messages.push(String(value)));
    const errors = spyOn(console, "error").mockImplementation((value) => messages.push(String(value)));
    let time = 0;
    const exec: typeof execTool = async () => ({
        success: false,
        exitCode: 1,
        stderr: "",
        stdout: "no session named fixture\n",
    });

    try {
        await watchApprovals({
            entry,
            exec,
            now: () => time,
            sleep: async (ms) => {
                time += ms;
            },
            timeoutMs: 1_000,
            pollMs: 5,
        });
        expect(messages[0]).toBe("[approver] status failed (exit 1): [escaped output] no session named fixture");
        expect(messages.filter((line) => line.startsWith("[approver] status failed"))).toHaveLength(10);
        expect(messages.at(-1)).toBe(
            "[approver] NEEDS LEAD: codex status failed 10 times in a row for fixture; stopped (escaped identifier)"
        );
        expect(time).toBe(45);
    } finally {
        output.mockRestore();
        errors.mockRestore();
    }
});

test("--run takes the run folder or its run.json, and refuses anything that would fall back to another repo", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "babysit-run-"));
    try {
        const card = join(dir, "run.json");
        fs.writeFileSync(card, SafeJSON.stringify({ repo: "example/playground" }));
        expect(runPaths(dir)).toEqual({ runDir: dir, cardPath: card });
        expect(runPaths(card)).toEqual({ runDir: dir, cardPath: card });
        expect(() => runPaths(join(dir, "missing"))).toThrow("is not a folder");
        expect(() => runPaths(join(dir, "missing", "run.json"))).toThrow("no run card");
        fs.writeFileSync(join(dir, "notes.md"), "x");
        expect(() => runPaths(join(dir, "notes.md"))).toThrow("is not a folder");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe("round 1 regression guards", () => {
    test("version resolution preserves merged fields and rejects mixed conflicts", () => {
        const text =
            '{\n<<<<<<< HEAD\n    "version": "1.0.96",\n=======\n    "version": "1.0.81",\n>>>>>>> child\n    "skills": "./new-skills/"\n}\n';
        expect(resolveVersionText(text)).toBe('{\n    "version": "1.0.96",\n    "skills": "./new-skills/"\n}\n');
        expect(
            resolveVersionText(text.replace('    "version": "1.0.81",', '    "version": "1.0.81",\n    "hooks": {}'))
        ).toBeNull();
        expect(
            resolveVersionText(text.replace("=======", '||||||| base\n    "version": "1.0.80",\n======='))
        ).toContain('"1.0.96"');
        expect(resolveVersionText(text.replace(">>>>>>> child", ">>>>>>> child\n<<<<<<< unclosed"))).toBeNull();
    });

    test("an older hit never hides an added hit in a space path or an unparseable hit", () => {
        const original = Bun.spawnSync;
        const diff = "+++ b/docs/New Guide.md\n@@ -0,0 +1 @@\n+fixture\n";
        let output = "    docs/old.md:4:fixture\n    docs/New Guide.md:1:fixture\n";
        const spawn = spyOn(Bun, "spawnSync").mockImplementation((command, options) =>
            original(
                [
                    process.execPath,
                    "-e",
                    command[0] === "bash"
                        ? "console.log(" + SafeJSON.stringify(output) + "); process.exit(1)"
                        : command.includes("ls-files")
                          ? "process.stdout.write('docs/old.md\\0docs/New Guide.md\\0')"
                          : "console.log(" + SafeJSON.stringify(diff) + ")",
                ],
                options
            )
        );
        try {
            expect(hitsInAddedLines(output, diff)).toEqual(["docs/New Guide.md:1"]);
            expect(hitsInAddedLines('    "docs/New\\tGuide.md":1:fixture', diff)).toEqual(["unparseable probe hit"]);
            expect(probeAddedLines({ wt: ".", from: "a", to: "b" })).toBe(false);
            output = "    docs/old.md:4:fixture\n    malformed hit\n";
            expect(probeAddedLines({ wt: ".", from: "a", to: "b" })).toBe(false);
            output = "    docs/old.md:4:fixture\n";
            expect(probeAddedLines({ wt: ".", from: "a", to: "b" })).toBe(true);
            expect(
                hitsInAddedLines("    docs/New Guide.md:1:fixture", '+++ "b/docs/New Guide.md"\n@@ -0,0 +1 @@')
            ).toEqual(["docs/New Guide.md:1"]);
        } finally {
            spawn.mockRestore();
        }
    });

    test("lsof must return a complete successful listing before reclamation", async () => {
        const original = Bun.spawn.bind(Bun);
        let code = 1;
        let listing = "p123\nn/fixture/open\n";
        let stderr = "";
        const spawn = spyOn(Bun, "spawn").mockImplementation(() =>
            original(
                [
                    process.execPath,
                    "-e",
                    `process.stdout.write(${SafeJSON.stringify(listing)}); process.stderr.write(${SafeJSON.stringify(stderr)}); process.exit(${code})`,
                ],
                { stdout: "pipe", stderr: "pipe" }
            )
        );
        try {
            await expect(openFiles()).rejects.toThrow("listing incomplete");
            code = 0;
            const open = await openFiles();
            expect(open.holds("/fixture/open")).toBe(true);
            expect(open.holds("/fixture/other")).toBe(false);
            stderr = "lsof: can't read the process table";
            await expect(openFiles()).rejects.toThrow("listing incomplete");
            stderr = "";
            listing = "p123\nftxt\n";
            await expect(openFiles()).rejects.toThrow("listing incomplete");
            listing = "";
            await expect(openFiles()).rejects.toThrow("listing incomplete");
        } finally {
            spawn.mockRestore();
        }
    });

    test("OpenFiles holds an open path and every folder above it, never a sibling that shares a prefix", () => {
        const open = new OpenFiles(["/fixture/root/a/b/held.log", "/fixture/root/other.txt"]);
        for (const path of [
            "/fixture/root/a/b/held.log",
            "/fixture/root/a/b",
            "/fixture/root/a",
            "/fixture/root",
            "/fixture/root/other.txt",
        ]) {
            expect(open.holds(path)).toBe(true);
        }
        for (const path of ["/fixture/root/a/bc", "/fixture/root/a/b/held", "/fixture/elsewhere", "/"]) {
            expect(open.holds(path)).toBe(false);
        }
    });

    test("recentOpenFiles reads a new listing only once the last one is older than the limit", async () => {
        let clock = 1_000;
        let reads = 0;
        const recent = recentOpenFiles(
            5_000,
            async () => {
                reads++;
                return new OpenFiles([], clock);
            },
            () => clock
        );
        const first = await recent();
        clock += 5_000;
        expect(await recent()).toBe(first);
        clock += 1;
        expect(await recent()).not.toBe(first);
        expect(reads).toBe(2);
    });

    test("a slow listing serves ten times as long as it took, so a busy Mac does not read one per entry", async () => {
        let clock = 0;
        let reads = 0;
        const recent = recentOpenFiles(
            5_000,
            async () => {
                reads++;
                const takenAt = clock;
                clock += 8_000;
                return new OpenFiles([], takenAt);
            },
            () => clock
        );
        await recent();
        clock = 80_000;
        await recent();
        expect(reads).toBe(1);
        clock = 80_001;
        await recent();
        expect(reads).toBe(2);
    });

    test("recentPending shares one reading of the pending requests until it is too old", () => {
        let clock = 0;
        let reads = 0;
        const pending = recentPending(
            2_000,
            () => {
                reads++;
                return [];
            },
            () => clock
        );
        pending();
        clock = 2_000;
        pending();
        expect(reads).toBe(1);
        clock = 2_001;
        pending();
        expect(reads).toBe(2);
    });

    test("executable probes remain on disk after success and timeout", async () => {
        const original = Bun.spawn;
        const files: string[] = [];
        let slow = false;
        // Run the existing interpreter, avoiding a new executable's OS approval during the test.
        const spawn = spyOn(Bun, "spawn").mockImplementation((command, options) => {
            files.push(String(command[0]));
            return original(
                slow ? [process.execPath, "-e", "await Bun.sleep(10000)"] : ["/bin/sh", String(command[0])],
                options
            );
        });
        try {
            expect(await newExecutablesStall(1000)).toBe(false);
            slow = true;
            expect(await newExecutablesStall(5)).toBe(true);
            for (const file of files) {
                expect(fs.readFileSync(file, "utf8")).toBe("#!/bin/sh\nexit 0\n");
            }
            expect(files).toHaveLength(2);
        } finally {
            spawn.mockRestore();
        }
    });

    test("plants require executed failures and completed passing runs", () => {
        const failed = "(fail) regression\n 0 pass\n 1 fail\n[test] suite complete (exit 1)";
        const passed = " 1 pass\n 0 fail\n[test] suite complete (exit 0)";
        expect(testEvidence({ code: 1, out: failed }, true)).toBe(true);
        expect(testEvidence({ code: 0, out: passed }, false)).toBe(true);
        for (const out of ["error: No matching export", "0 pass\n0 fail\n[test] suite complete (exit 1)"]) {
            expect(testEvidence({ code: 1, out }, true)).toBe(false);
        }
        expect(testEvidence({ code: 1, out: failed.replace("[test] suite complete (exit 1)", "") }, true)).toBe(true);
        expect(testEvidence({ code: 1, out: "1 fail\n[test] suite complete (exit 1)" }, true)).toBe(true);
        expect(testEvidence({ code: 0, out: passed.replace("[test] suite complete (exit 0)", "") }, false)).toBe(false);
        expect(testEvidence({ code: 0, out: "0 pass\n0 fail\n[test] suite complete (exit 0)" }, false)).toBe(false);
        expect(testEvidence({ code: 1, out: "Executed 2 tests, with 1 failure" }, true)).toBe(true);
        expect(testEvidence({ code: 0, out: "Executed 2 tests, with 0 failures" }, false)).toBe(true);
    });

    test("judge pack includes the worker report next to the claims and diff", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-judge-"));
        const report = join(dir, "report.txt");
        fs.writeFileSync(report, "VERIFY: fixture check passed\nOPEN: fixture concern\n");
        const result = Bun.spawnSync(
            [process.execPath, join(import.meta.dir, "judge-pack.ts"), "--range", "HEAD..HEAD", "--report", report],
            { stdout: "pipe", stderr: "pipe", env: process.env }
        );
        expect(result.exitCode).toBe(0);
        expect(result.stdout.toString()).toContain("VERIFY: fixture check passed");
        expect(result.stdout.toString()).toContain("OPEN: fixture concern");
        expect(result.stdout.toString()).toContain("# Diff HEAD..HEAD");
    });
});

describe("round 2 regression guards", () => {
    test("Swift slot has one owner for concurrent stale-file contenders and releases on exit", async () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-slot-"));
        const lock = join(dir, "slot.lock");
        fs.writeFileSync(lock, "99999999");
        const module = join(import.meta.dir, "swift-slot.ts");
        const code =
            "const { trySwiftSlot } = await import(" +
            SafeJSON.stringify(module) +
            "); const release = trySwiftSlot(" +
            SafeJSON.stringify(lock) +
            '); console.log(release ? "held" : "busy"); if (release) { for await (const _ of Bun.stdin.stream()) { break; } }';
        const children = [0, 1].map(() =>
            Bun.spawn([process.execPath, "-e", code], {
                stdin: "pipe",
                stdout: "pipe",
                stderr: "pipe",
                env: process.env,
            })
        );
        try {
            const results = await Promise.all(
                children.map(async (child) => {
                    const first = await child.stdout.getReader().read();
                    return new TextDecoder().decode(first.value).trim();
                })
            );
            expect(results.sort()).toEqual(["busy", "held"]);
            expect(trySwiftSlot(lock)).toBeNull();
        } finally {
            for (const child of children) {
                child.stdin.end("release\n");
            }
            await Promise.all(children.map((child) => child.exited));
        }
        const release = trySwiftSlot(lock);
        expect(release).not.toBeNull();
        release?.();
        release?.();
        expect(fs.readFileSync(lock, "utf8")).toBe("99999999");
        // The old unlink/read race cannot arise: missing files are created and no PID file is read.
        const fresh = trySwiftSlot(join(dir, "missing.lock"));
        expect(fresh).not.toBeNull();
        fresh?.();
    });

    test("standalone Swift library, executable and test commands share the package identity", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-swift-"));
        const pkg = join(dir, "Fixture-Kit");
        fs.mkdirSync(pkg);
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main: dir }));
        const dump = SafeJSON.stringify({
            targets: [
                { name: "Kit", type: "regular" },
                { name: "App", type: "executable" },
                { name: "KitTests", type: "test" },
            ],
        });
        for (const target of ["Sources/Kit", "Sources/App", "Tests/KitTests"]) {
            fs.mkdirSync(join(pkg, target), { recursive: true });
            fs.writeFileSync(
                join(pkg, target, "Fixture.swift"),
                target.startsWith("Tests/") ? "@testable import App\n" : "package func fixture() {}\n"
            );
        }
        const original = Bun.spawnSync;
        const success = original([process.execPath, "-e", ""], { stdout: "pipe", stderr: "pipe", env: process.env });
        const commands: string[][] = [];
        const spawn = spyOn(Bun, "spawnSync").mockImplementation((command) => {
            const words = Array.from(command, String);
            if (words[1] === "package") {
                return { ...success, stdout: Buffer.from(dump) };
            }
            if (words[0] === "xcrun" && words[1] === "swiftc") {
                commands.push(words);
                const moduleName = words[words.indexOf("-module-name") + 1];
                if (words.includes("-emit-module") && words.includes("-enable-testing")) {
                    fs.writeFileSync(words[words.indexOf("-emit-module-path") + 1], "fresh " + moduleName);
                }
                const appModule = join(dir, "out", "App.swiftmodule");
                const good =
                    words.includes("-package-name") &&
                    words[words.indexOf("-package-name") + 1] === "fixture_kit" &&
                    (moduleName !== "KitTests" ||
                        (fs.existsSync(appModule) && fs.readFileSync(appModule, "utf8") === "fresh App"));
                return {
                    ...success,
                    exitCode: good ? 0 : 1,
                    stderr: Buffer.from(good ? "" : "fixture.swift:1: error: package name required"),
                };
            }
            return { ...success, stdout: Buffer.from(dir) };
        });
        const argv = process.argv;
        process.argv = [
            process.execPath,
            "swift-typecheck.ts",
            "--package",
            pkg,
            "--run",
            dir,
            "--out",
            join(dir, "out"),
            "--deps",
            dir,
        ];
        try {
            expect(typecheckPackage()).toBe(0);
            expect(commands).toHaveLength(3);
            expect(commands.filter((words) => words.includes("-emit-module"))).toHaveLength(2);
            expect(commands.filter((words) => words.includes("-typecheck"))).toHaveLength(1);
            const app = commands.find((words) => words.includes("App"));
            expect(app).toContain("-enable-testing");
            expect(fs.readFileSync(join(pkg, "Tests/KitTests/Fixture.swift"), "utf8")).toContain(
                "@testable import App"
            );
        } finally {
            spawn.mockRestore();
            process.argv = argv;
        }
    });

    test("worker attribution parses unchanged ledgers once, and refreshes changed or removed ledgers", () => {
        const dirs = [0, 1].map(() => fs.mkdtempSync(join(tmpdir(), "babysit-task-")));
        appendEvent(dirs[0], { kind: "spawn", worker: "worker", pr: 1, round: 1, at: "2026-01-01T00:00:00Z" });
        appendEvent(dirs[1], { kind: "steer", worker: "worker", pr: 2, round: 2, at: "2026-01-01T01:00:00Z" });
        let reads = 0;
        const lookup = createTaskLookup({
            dirs,
            read: (dir) => {
                reads++;
                return readEvents(dir);
            },
        });
        for (let n = 0; n < 100; n++) {
            expect(lookup("worker")).toBe(" #2 r2");
            expect(lookup("missing")).toBe("");
        }
        expect(reads).toBe(2);
        appendEvent(dirs[0], { kind: "steer", worker: "worker", pr: 3, round: 1, at: "2026-01-01T02:00:00Z" });
        expect(lookup("worker")).toBe(" #3 r1");
        expect(reads).toBe(3);
        fs.renameSync(join(dirs[0], "ledger.jsonl"), join(dirs[0], "saved.jsonl"));
        expect(lookup("worker")).toBe(" #2 r2");
        expect(reads).toBe(3);
    });

    test("failed continuations never skip nonempty picks or hide skip failures", () => {
        let empty = false;
        let continuation = 1;
        let skip = 0;
        let state = 0;
        let unmerged = "";
        const calls: string[] = [];
        const git = (args: string[]) => {
            calls.push(args.join(" "));
            if (args[1] === "--continue") {
                return { code: continuation, out: "commit failed" };
            }
            if (args[1] === "--skip") {
                return { code: skip, out: "skip diagnostic" };
            }
            if (args[0] === "rev-parse") {
                return { code: state, out: "fixture-sha" };
            }
            if (args[0] === "ls-files") {
                return { code: 0, out: unmerged };
            }
            return { code: empty ? 0 : 1, out: "" };
        };
        expect(continueVersionPick(git)).toEqual({ code: 1, out: "commit failed" });
        expect(calls).not.toContain("cherry-pick --skip");
        empty = true;
        expect(continueVersionPick(git).skipped).toBe(true);
        skip = 1;
        expect(continueVersionPick(git)).toEqual({ code: 1, out: "commit failedskip diagnostic" });
        calls.length = 0;
        state = 1;
        expect(continueVersionPick(git).code).toBe(1);
        expect(calls).not.toContain("cherry-pick --skip");
        state = 0;
        unmerged = "unmerged fixture";
        expect(continueVersionPick(git).code).toBe(1);
        expect(calls).not.toContain("cherry-pick --skip");
        continuation = 0;
        calls.length = 0;
        expect(continueVersionPick(git).code).toBe(0);
        expect(calls).toEqual(["cherry-pick --continue"]);
    });

    test("landing push is recorded before any later merge failure, and failed pushes record nothing", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-land-"));
        const options = {
            run: dir,
            pr: 536,
            branch: "fixture",
            oldHead: "before",
            newHead: "after",
            result: { code: 0, out: "pushed" },
        };
        recordLandingPush(options);
        expect(readEvents(dir)).toMatchObject([
            { kind: "push", pr: 536, meta: { branch: "fixture", from: "before", to: "after", source: "land.ts" } },
        ]);
        expect(() => recordLandingPush({ ...options, result: { code: 1, out: "push rejected" } })).toThrow(
            "push rejected"
        );
        expect(readEvents(dir)).toHaveLength(1);
    });
});

describe("round 5 carried findings", () => {
    const workerFor = (backend: "grok" | "codex") => ({
        backend,
        name: "fixture",
        label: backend + ":fixture",
        lastAt: 0,
        running: true,
        stallSaid: false,
        hiddenTools: 0,
        seen: new Set<string>(),
        seenTurn: 1,
    });
    const feed = (lines: string[]) => [
        process.execPath,
        "-e",
        "process.stdout.write(" + SafeJSON.stringify(lines.join("\n") + "\n") + ")",
    ];

    test("Codex displays repeated commands within and across turns", async () => {
        const output: string[] = [];
        const log = spyOn(console, "log").mockImplementation((value) => output.push(String(value)));
        const worker = workerFor("codex");
        const tool = "\u{1f527} exec_command echo fixture";
        try {
            expect(
                await pump(
                    worker,
                    feed(["\u25B6 turn 1", tool, tool, "\u2714 turn 1", "\u25B6 turn 2", tool, "\u2714 turn 2"])
                )
            ).toBe(0);
            expect(output.filter((line) => line.includes("tool exec_command echo fixture"))).toHaveLength(3);
            // A restarted session-long --tail 0 feed contains new events, even if their text repeats.
            expect(await pump(worker, feed(["\u25B6 turn 3", tool, "\u2714 turn 3"]))).toBe(0);
            expect(output.filter((line) => line.includes("tool exec_command echo fixture"))).toHaveLength(4);
        } finally {
            log.mockRestore();
        }
    });

    test("Grok deduplicates replayed positions, preserving equal calls and new turns", async () => {
        const output: string[] = [];
        const log = spyOn(console, "log").mockImplementation((value) => output.push(String(value)));
        const worker = workerFor("grok");
        const tool = "\u{1f527} exec_command echo fixture";
        const partial = ["\u25B6 turn 1", tool, "\u{1f527} read_file fixture", tool];
        const complete = [...partial, tool, "\u2714 turn 1"];
        try {
            expect(await pump(worker, feed(partial))).toBe(0);
            expect(output.filter((line) => line.includes("tool exec_command echo fixture"))).toHaveLength(2);
            expect(worker.hiddenTools).toBe(1);
            expect(await pump(worker, feed(complete))).toBe(0);
            expect(output.filter((line) => line.includes("tool exec_command echo fixture"))).toHaveLength(3);
            expect(worker.hiddenTools).toBe(1);
            const afterComplete = output.length;
            expect(await pump(worker, feed(complete))).toBe(0);
            expect(output).toHaveLength(afterComplete);
            expect(worker.hiddenTools).toBe(1);
            worker.seenTurn = 2;
            expect(await pump(worker, feed(["\u25B6 turn 2", tool, tool, "\u2714 turn 2"]))).toBe(0);
            expect(output.filter((line) => line.includes("tool exec_command echo fixture"))).toHaveLength(5);
        } finally {
            log.mockRestore();
        }
    });

    test("judge pack rejects invalid refs and worktrees without overwriting an existing pack", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-judge-errors-"));
        const out = join(dir, "pack.md");
        const script = join(import.meta.dir, "judge-pack.ts");
        fs.writeFileSync(out, "existing approved pack\n");
        for (const args of [
            ["--range", "missing-fixture-ref..HEAD"],
            ["--wt", join(dir, "missing"), "--range", "HEAD..HEAD"],
        ]) {
            const result = Bun.spawnSync([process.execPath, script, ...args, "--out", out], {
                stdout: "pipe",
                stderr: "pipe",
                env: process.env,
            });
            expect(result.exitCode).not.toBe(0);
            expect(result.stderr.toString()).toContain("git log");
            expect(result.stderr.toString()).toContain("failed (exit");
            expect(result.stdout.toString()).toBe("");
            expect(fs.readFileSync(out, "utf8")).toBe("existing approved pack\n");
        }
    });

    test("judge pack stops at any failed Git stage, including a per-file diff", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-judge-stages-"));
        const script = join(import.meta.dir, "judge-pack.ts");
        for (const stage of ["log", "--stat", "--name-only", "per-file"]) {
            const preload = join(dir, stage + ".ts");
            const out = join(dir, stage + ".md");
            const mock = [
                "const spawn = Bun.spawnSync;",
                "Bun.spawnSync = (args, options) => {",
                "  const stage = " + SafeJSON.stringify(stage) + ";",
                "  if (args[0] === 'git') {",
                "    const fail = stage === 'per-file' ? args[3] === 'diff' && args.includes('--') : args.includes(stage);",
                "    if (fail) return spawn([process.execPath, '-e', 'console.error(\"fixture Git read failed\");process.exit(42)'], options);",
                "    if (stage === 'per-file' && args.includes('--name-only')) return spawn([process.execPath, '-e', 'console.log(\"fixture.ts\")'], options);",
                "  }",
                "  return spawn(args, options);",
                "};",
            ].join("\n");
            fs.writeFileSync(preload, mock);
            fs.writeFileSync(out, "existing approved pack\n");
            const result = Bun.spawnSync(
                [process.execPath, "--preload", preload, script, "--range", "HEAD..HEAD", "--out", out],
                { stdout: "pipe", stderr: "pipe", env: process.env }
            );
            expect(result.exitCode).not.toBe(0);
            expect(result.stderr.toString()).toContain("failed (exit 42)");
            expect(result.stderr.toString()).toContain("fixture Git read failed");
            expect(result.stdout.toString()).toBe("");
            expect(fs.readFileSync(out, "utf8")).toBe("existing approved pack\n");
        }
    });
});

test("generated worker briefs follow the round and dedicated-review policy", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "babysit-policy-"));
    const preload = join(dir, "github-fixture.ts");
    fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main: dir }));
    const pulls = [
        [
            { number: 535, head: { ref: "feature/base" }, base: { ref: "main" } },
            { number: 536, head: { ref: "fixture" }, base: { ref: "feature/base" } },
            { number: 537, head: { ref: "feature/top" }, base: { ref: "fixture" } },
        ],
    ];
    const files = [
        Array.from({ length: 100 }, (_, i) => ({ filename: `src/file-${i}.ts` })),
        [{ filename: "src/last.ts" }],
    ];
    for (const [changedFiles, round, dedicated, all] of [
        [63, 1, false, true],
        [63, 2, false, true],
        [63, 3, false, false],
        [120, 3, false, false],
        [120, 4, false, false],
        [120, 32, true, true],
    ] as const) {
        const metadata = {
            number: 536,
            title: "Fixture review",
            headRefName: "fixture",
            baseRefName: "feature/base",
            changedFiles,
        };
        fs.writeFileSync(
            preload,
            [
                "Bun.spawnSync=(args)=>{",
                "if(args[0]!=='gh') return {exitCode:0,stdout:Buffer.from(''),stderr:Buffer.alloc(0)};",
                "if(args[1]==='pr') return {exitCode:0,stdout:Buffer.from(JSON.stringify(" +
                    SafeJSON.stringify(metadata) +
                    ")),stderr:Buffer.alloc(0)};",
                "if(args[2].includes('/pulls') && (!args.includes('--paginate') || !args.includes('--slurp'))) throw new Error('pagination required');",
                "const data=args[2].includes('/files?') ? " +
                    SafeJSON.stringify(files) +
                    " : args[2].includes('/pulls?') ? " +
                    SafeJSON.stringify(pulls) +
                    " : null;",
                "return {exitCode:0,stdout:Buffer.from(data ? JSON.stringify(data) : 'main\\n'),stderr:Buffer.alloc(0)};",
                "};",
            ].join("\n")
        );
        const target = join(dir, "brief-" + round + ".md");
        const result = Bun.spawnSync(
            [
                process.execPath,
                "--preload",
                preload,
                join(import.meta.dir, "fill-brief.ts"),
                "--run",
                dir,
                "--pr",
                "536",
                "--round",
                String(round),
                ...(dedicated ? ["--dedicated-review"] : []),
                "--wt",
                dir,
                "--out",
                target,
            ],
            { stdout: "pipe", stderr: "pipe", env: process.env }
        );
        expect(result.exitCode).toBe(0);
        const brief = fs.readFileSync(target, "utf8");
        expect(brief).toContain(all ? "fix EVERY valid finding" : "fix Critical, Major and High");
        expect(brief).toContain("A valid security finding is always fixed");
        expect(brief).toContain("Change every file the fix needs in this PR");
        expect(brief).toContain("#535 feature/base");
        expect(brief).toContain("#537 feature/top");
        expect(brief).toContain("`src/file-0.ts`");
        expect(brief).toContain("`src/last.ts`");
        if (!all) {
            expect(brief).toContain("about 20 changed lines");
            expect(brief).toContain("deferred");
            expect(brief).toContain("OPEN");
            expect(brief).not.toContain("never defer");
        }
        expect(brief).not.toContain("not worth a change");
        expect(brief).not.toContain("You may change only the PR's own files");
        expect(brief).not.toContain("do NOT fix that one");
    }
});

describe("round 6 regressions", () => {
    test("the Grok watch loop follows the active log with finished-turn metadata", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-active-turn-"));
        const script = join(import.meta.dir, "watch-workers.ts");
        const cli = join(import.meta.dir, "../../../../src/utils/cli/index.ts");
        const paths = join(import.meta.dir, "../../../../src/utils/grok/worker-paths.ts");
        for (const [index, meta, active] of [
            [0, { running: true, turns: 0, activeTurn: { turn: 1 } }, 1],
            [1, { running: true, turns: 0 }, 1],
            [2, { running: true, turns: 3, activeTurn: { turn: 7 } }, 7],
        ] as const) {
            const preload = join(dir, "preload-" + index + ".ts");
            const logFile = join(dir, "turn-" + active + ".jsonl");
            fs.writeFileSync(logFile, "fixture\n");
            const feed = "\u{1f527} run_terminal_command echo fixture\n\u{1f4ac} Continue?\n\u2714 turn complete\n";
            fs.writeFileSync(
                preload,
                [
                    "import { mock } from 'bun:test';",
                    "import * as cli from " + SafeJSON.stringify(cli) + ";",
                    "import * as paths from " + SafeJSON.stringify(paths) + ";",
                    "const originalCli = {...cli}; const originalPaths = {...paths}; let reads = 0;",
                    "mock.module(" + SafeJSON.stringify(cli) + ", () => ({...originalCli, execTool: async (args) => {",
                    "  if (args[0] !== 'grok' || args[1] !== 'status') throw new Error('unexpected tool execution');",
                    "  const meta = reads++ === 0 ? " +
                        SafeJSON.stringify(meta) +
                        " : {running:false, turns:" +
                        active +
                        ",lastTurn:{turn:" +
                        active +
                        ",exitCode:0}};",
                    "  return {success:true,exitCode:0,stderr:'',stdout:JSON.stringify(meta)};",
                    "}}));",
                    "mock.module(" +
                        SafeJSON.stringify(paths) +
                        ", () => ({...originalPaths, turnLogPath: (_name, turn) => " +
                        SafeJSON.stringify(dir + "/turn-") +
                        " + turn + '.jsonl'}));",
                    "const spawn = Bun.spawn;",
                    "Bun.spawn = (args, options) => {",
                    "  if (!args.includes('grok') || !args.includes('tail')) throw new Error('unexpected child execution');",
                    "  return spawn([process.execPath, '-e', " +
                        SafeJSON.stringify("process.stdout.write(" + SafeJSON.stringify(feed) + ")") +
                        "], {...options,env:process.env});",
                    "};",
                    "let elapsed = 0; const initial = Date.now(); Date.now = () => initial + elapsed;",
                    "Bun.sleep = async (ms) => { elapsed += ms; if (ms === 3000) process.exit(0); };",
                ].join("\n")
            );
            const result = Bun.spawnSync([process.execPath, "--preload", preload, script, "grok:fixture"], {
                stdout: "pipe",
                stderr: "pipe",
                env: process.env,
                timeout: 5000,
            });
            expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: "" });
            const out = result.stdout.toString();
            expect(out).toContain("turn " + active + " RUNNING");
            expect(out).toContain("tool run_terminal_command echo fixture");
            expect(out).toContain("QUESTION Continue?");
            expect(out).toContain("turn " + active + " ENDED exit=0");
            expect(out).not.toContain("log unavailable");
        }
    });

    test("plant evidence accepts parsed failures without a wrapper marker and any failing XCTest count", () => {
        for (const out of [
            "(fail) fixture one\n(fail) fixture two\n240 pass\n2 fail\n",
            "Executed 1 test, with 3 failures in 0.1 seconds\nExecuted 0 tests, with 0 failures\ntrailer\n",
            "\x1b[31m 240 pass\x1b[0m\n\x1b[31m 2 fail\x1b[0m\n(fail) fixture\n",
        ]) {
            expect(testEvidence({ code: 1, out }, true)).toBe(true);
            expect(testEvidence({ code: 0, out }, true)).toBe(false);
        }
        for (const out of [
            "Unhandled error between tests\nSyntaxError: No matching export\n0 pass\n1 fail\n[test] suite complete (exit 1)",
            "SyntaxError: Unexpected token\n0 pass\n1 fail\n",
        ]) {
            expect(testEvidence({ code: 1, out }, true)).toBe(false);
        }
    });

    test("plant CLI distinguishes import breakage from a caught behavior fault and restores the source", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-plant-evidence-"));
        const source = join(dir, "source.ts");
        const preload = join(dir, "preload.ts");
        const script = join(import.meta.dir, "plant.ts");
        const loadFailure =
            "Unhandled error between tests\nSyntaxError: No matching export\n0 pass\n1 fail\n[test] suite complete (exit 1)";
        for (const [mode, failed] of [
            ["load", loadFailure],
            ["behavior", "(fail) fixture\n240 pass\n2 fail\n"],
        ]) {
            fs.writeFileSync(source, "fixed\n");
            fs.writeFileSync(
                preload,
                [
                    "import { readFileSync } from 'node:fs'; const spawn = Bun.spawnSync;",
                    "Bun.spawnSync = (args, options) => {",
                    "  if (args[0] === 'git') return spawn([process.execPath,'-e',args[1] === 'show' ? 'console.log(\"old\")' : 'void 0'], options);",
                    "  if (args[0] !== 'bun' || args[1] !== 'scripts/test.ts') throw new Error('unexpected command');",
                    "  const planted = readFileSync(" + SafeJSON.stringify(source) + ", 'utf8').trim() === 'old';",
                    "  const out = planted ? " +
                        SafeJSON.stringify(failed) +
                        " : '1 pass\\n0 fail\\n[test] suite complete (exit 0)';",
                    "  return spawn([process.execPath,'-e','console.log(' + JSON.stringify(out) + ');process.exit(' + (planted ? 1 : 0) + ')'], options);",
                    "};",
                ].join("\n")
            );
            const result = Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    script,
                    "--wt",
                    dir,
                    "--file",
                    "source.ts",
                    "--test",
                    "fixture.test.ts",
                ],
                { stdout: "pipe", stderr: "pipe", env: process.env, timeout: 5000 }
            );
            const out = result.stdout.toString();
            expect(fs.readFileSync(source, "utf8")).toBe("fixed\n");
            if (mode === "load") {
                expect(result.exitCode).toBe(1);
                expect(out).toContain("the plant broke the test's import, plant a behaviour fault instead");
                expect(out).not.toContain("\u2714 the tests catch the fault");
            } else {
                expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: "" });
                expect(out).toContain("\u2714 the tests catch the fault and pass on the fix");
            }
        }
    });
});

describe("round 6 judge log regressions", () => {
    test("XCTest totals with skipped tests provide failing and passing evidence", () => {
        // Inline total copied from real-logs/xctest-fail-with-skipped.log; runtime never reads the work folder.
        const total = "\t Executed 25 tests, with 1 test skipped and 1 failure (0 unexpected) in 2.120 (2.165) seconds";
        const trailer =
            "\n\u25C7 Test run started.\n\u2714 Test run with 0 tests in 0 suites passed after 0.001 seconds.";
        expect(summarize(total + trailer)).toBe(total.trim());
        expect(testEvidence({ code: 1, out: total + trailer }, true)).toBe(true);
        expect(testEvidence({ code: 0, out: total + trailer }, false)).toBe(false);
        for (const skipped of ["1 test skipped", "2 tests skipped"]) {
            const passed = total.replace("1 test skipped", skipped).replace("1 failure", "0 failures");
            expect(testEvidence({ code: 0, out: passed + trailer }, false)).toBe(true);
            expect(testEvidence({ code: 1, out: passed + trailer }, true)).toBe(false);
        }
    });

    test("completed Bun counts take precedence over a logged SyntaxError fixture", () => {
        // Relevant lines copied from real-logs/bun-pass-with-syntaxerror-fixture.log.
        const out = [
            "WARN: [cmux-install] invalid installation manifest",
            '      "type": "SyntaxError",',
            "          SyntaxError: Unexpected token 'b', \"{broken\" is not valid JSON",
            " 944 pass",
            " 6 skip",
            " 0 fail",
            " 3115 expect() calls",
            "Ran 950 tests across 114 files. [19.68s]",
            "[test] suite complete (exit 0)",
        ].join("\n");
        expect(testEvidence({ code: 0, out }, false)).toBe(true);
        expect(testEvidence({ code: 1, out }, true)).toBe(false);
        expect(testEvidence({ code: 0, out: out.replace("944 pass", "0 pass") }, false)).toBe(false);
        expect(testEvidence({ code: 0, out: "SyntaxError: Unexpected token" }, false)).toBe(false);
    });

    test("only whole Bun summary lines count, never test names or inline prose", () => {
        // Summary lines copied from real-logs/bun-pass-with-syntaxerror-fixture.log.
        const totals =
            " 944 pass\n 6 skip\n 0 fail\n 3115 expect() calls\nRan 950 tests across 114 files. [19.68s]\n[test] suite complete (exit 0)";
        const out = "(pass) retries 3 fail before recovering\n" + totals;
        expect(summarize(out)).toBe("944 pass 0 fail");
        expect(testEvidence({ code: 0, out }, false)).toBe(true);
        expect(testEvidence({ code: 1, out }, true)).toBe(false);
        for (const name of ["(pass) retries 3 fail before recovering", "exit 1 \u00B7 240 pass 2 fail"]) {
            expect(summarize(name)).toBe("no test count");
            expect(testEvidence({ code: 1, out: name }, true)).toBe(false);
        }
    });

    test("ANSI-colored whole summary lines must be stripped before counting", () => {
        const failed = "\u001b[32m 7 pass\u001b[0m\n\u001b[31m 1 fail\u001b[0m\n(fail) fixture\n";
        expect(summarize(failed)).toBe("7 pass 1 fail");
        expect(testEvidence({ code: 1, out: failed }, true)).toBe(true);
        const passed = "\u001b[32m 7 pass\u001b[0m\n\u001b[32m 0 fail\u001b[0m\n[test] suite complete (exit 0)";
        expect(summarize(passed)).toBe("7 pass 0 fail");
        expect(testEvidence({ code: 0, out: passed }, false)).toBe(true);
    });
});

describe("round 7 review regressions", () => {
    function reclaimFixture() {
        const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-reclaim-")));
        const root = join(dir, "tmp");
        const run = join(dir, "run");
        const home = join(dir, "home");
        for (const folder of [root, run, home]) {
            fs.mkdirSync(folder);
        }
        const native = join(home, ".grok", "sessions");
        const managed = join(home, "managed", "sessions");
        const preload = join(dir, "preload.ts");
        const sessionModule = join(import.meta.dir, "../../../../src/utils/providers/session-paths.ts");
        fs.writeFileSync(
            preload,
            [
                "import {mock} from 'bun:test'; import * as fs from 'node:fs';",
                "const original = {...fs};",
                // killApply: the apply dies where it starts to delete its quarantine, as a killed apply does.
                "const killApply = process.env.TMP_RECLAIM_FIXTURE_KILL_APPLY === '1';",
                "mock.module('node:fs', () => ({...original, realpathSync: (p) => p === '/tmp' ? " +
                    SafeJSON.stringify(root) +
                    " : original.realpathSync(p), rmSync: (p, o) => { if (killApply && String(p).includes('/.tmp-reclaim-')) process.exit(9); return original.rmSync(p, o); }}));",
                "mock.module(" +
                    SafeJSON.stringify(sessionModule) +
                    ", () => ({nativeSessionRoots: (kind) => kind === 'grok' ? " +
                    SafeJSON.stringify([native, managed]) +
                    " : kind === 'claude' ? " +
                    SafeJSON.stringify([join(home, ".claude", "projects")]) +
                    " : [], nativeTranscriptMaxDepth: () => 4, nativeHomePath: (kind, ...segments) => " +
                    SafeJSON.stringify(home) +
                    " + '/.' + kind + (segments.length ? '/' + segments.join('/') : '')}));",
                // The one command reclaim may run is the ACL drop before a repeated delete; any other is a defect.
                "const spawnSync = Bun.spawnSync; Bun.spawnSync = (args, opts) => { if (args[0] === '/bin/chmod' && args[1] === '-RN') return spawnSync(args, opts); throw new Error('unexpected command'); };",
                // The open-file listing is the one async spawn faked; any other spawn runs as it would.
                "const spawn = Bun.spawn; Bun.spawn = (args, opts) => args[0] !== '/usr/sbin/lsof' ? spawn(args, opts) :",
                "{stdout:'p1\\nn/unrelated-fixture-file',stderr:'',exited:Promise.resolve(0),kill(){}};",
            ].join("\n")
        );
        const execute = (args: string[], cwd?: string, extraEnv: Record<string, string> = {}) =>
            Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "tmp-reclaim.ts"),
                    "--run",
                    run,
                    ...args,
                ],
                {
                    cwd,
                    stdout: "pipe",
                    stderr: "pipe",
                    timeout: 5000,
                    env: { ...env.getProcessEnv(), HOME: home, TMPDIR: root, ...extraEnv },
                }
            );
        return { dir, root, run, native, managed, execute };
    }

    test("reclaim protects Grok directory identities from native and managed provider roots", () => {
        const s = reclaimFixture();
        const ids = ["55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666"];
        for (const [index, top] of [s.native, s.managed].entries()) {
            const transcript = join(top, "fixture-cwd", ids[index]);
            fs.mkdirSync(transcript, { recursive: true });
            fs.writeFileSync(join(transcript, "chat_history.jsonl"), "{}\n");
            fs.mkdirSync(join(s.root, "scratch-" + ids[index].slice(0, 8)));
        }
        const dead = join(s.root, "dead-scratch");
        fs.mkdirSync(dead);
        const result = s.execute(["--min-age-hours", "0"]);
        expect({ code: result.exitCode, err: result.stderr.toString() }).toEqual({ code: 0, err: "" });
        const planPath = /plan: (.+)/.exec(result.stdout.toString())?.[1] ?? "";
        const plan = SafeJSON.parse(fs.readFileSync(planPath, "utf8"), { strict: true });
        expect(plan.candidates.map((candidate: { path: string }) => candidate.path)).toEqual([dead]);
        expect(result.stdout.toString()).toContain('"live-session":2');
    });

    test("a quarantine is live only while the apply that named it runs", () => {
        expect(isLiveQuarantine(".tmp-reclaim-4242-Ab12Cd", () => true)).toBe(true);
        expect(isLiveQuarantine(".tmp-reclaim-4242-Ab12Cd", () => false)).toBe(false);
        // A folder from before the pid was in the name is judged by age like any other entry.
        expect(isLiveQuarantine(".tmp-reclaim-Ab12Cd", () => true)).toBe(false);
        expect(isLiveQuarantine("scratch-4242-x", () => true)).toBe(false);
    });

    test("reclaim lists an orphaned quarantine and spares the one a running apply holds", () => {
        const s = reclaimFixture();
        const orphan = join(s.root, ".tmp-reclaim-999999999-Ab12Cd");
        const legacy = join(s.root, ".tmp-reclaim-Ef34Gh");
        const live = join(s.root, `.tmp-reclaim-${process.pid}-Ij56Kl`);
        for (const folder of [orphan, legacy, live]) {
            fs.mkdirSync(folder, { mode: 0o700 });
            fs.writeFileSync(join(folder, "0-moved-entry"), "fixture");
        }
        const result = s.execute(["--min-age-hours", "0"]);
        expect({ code: result.exitCode, err: result.stderr.toString() }).toEqual({ code: 0, err: "" });
        const planPath = /plan: (.+)/.exec(result.stdout.toString())?.[1] ?? "";
        const plan = SafeJSON.parse(fs.readFileSync(planPath, "utf8"), { strict: true });
        expect(plan.candidates.map((candidate: { path: string }) => candidate.path).sort()).toEqual(
            [orphan, legacy].sort()
        );
        expect(result.stdout.toString()).toContain('"live-quarantine":1');
    });

    test("a request recorded for an entry a killed apply had moved gets it back before the quarantine is deleted", () => {
        const s = reclaimFixture();
        const session = join(s.root, "cc", "fixture-project", "96969696-9999-4999-8999-999999999996");
        const asideDir = join(session, "rm-aside", "20261101-000000-3-abcd");
        fs.mkdirSync(asideDir, { recursive: true });
        const copy = "z".repeat(20_000_000);
        fs.writeFileSync(join(asideDir, "0-z-copy.txt"), copy);
        const planOf = (result: ReturnType<typeof s.execute>) => /plan: (.+)/.exec(result.stdout.toString())?.[1] ?? "";

        const first = planOf(s.execute(["--min-age-hours", "0"]));
        const killed = s.execute(["--apply", "--plan", first], undefined, { TMP_RECLAIM_FIXTURE_KILL_APPLY: "1" });
        expect({ code: killed.exitCode, moved: fs.existsSync(session) }).toEqual({ code: 9, moved: false });

        const request: RmRequest = {
            id: "z9gbg5",
            createdAt: "2026-11-01T17:00:00.000Z",
            cwd: s.root,
            caller: { sessionId: "96969696-9999-4999-8999-999999999996", agent: "claude", project: "fixture-project" },
            kind: "delete",
            status: "pending",
            asideDir,
            targets: [],
            reason: null,
        };
        saveRmRequest(request);

        try {
            const second = planOf(s.execute(["--min-age-hours", "0"]));
            const applied = s.execute(["--apply", "--plan", second]);
            expect({ code: applied.exitCode, err: applied.stderr.toString() }).toEqual({ code: 0, err: "" });
            expect(fs.readFileSync(join(asideDir, "0-z-copy.txt"), "utf8")).toBe(copy);
            // The 20 MB went back where they were, so they are not reported as freed.
            expect(applied.stdout.toString()).toContain("about 0.00 GB");
            expect(fs.readdirSync(s.root).filter((name) => name.startsWith(".tmp-reclaim-"))).toEqual([]);
        } finally {
            saveRmRequest({ ...request, status: "denied" });
        }
    });

    test("reclaim lists an orphaned quarantine at the default age, since moving old entries into it made it new", () => {
        const s = reclaimFixture();
        const orphan = join(s.root, ".tmp-reclaim-999999999-Mn78Op");
        fs.mkdirSync(orphan, { mode: 0o700 });
        fs.writeFileSync(join(orphan, "0-moved-entry"), "fixture");
        const result = s.execute([]);
        expect({ code: result.exitCode, err: result.stderr.toString() }).toEqual({ code: 0, err: "" });
        const planPath = /plan: (.+)/.exec(result.stdout.toString())?.[1] ?? "";
        const plan = SafeJSON.parse(fs.readFileSync(planPath, "utf8"), { strict: true });
        expect(plan.candidates.map((candidate: { path: string }) => candidate.path)).toContain(orphan);
    });

    test.if(process.platform === "darwin")(
        "reclaim empties a quarantine that holds a file whose ACL denies delete",
        () => {
            const s = reclaimFixture();
            const orphan = join(s.root, ".tmp-reclaim-999999999-Qr90St");
            const locked = join(orphan, "0-acl-fixture", "partner");
            fs.mkdirSync(join(orphan, "0-acl-fixture"), { recursive: true, mode: 0o700 });
            fs.writeFileSync(locked, "fixture");
            expect(
                Bun.spawnSync(["/bin/chmod", "+a", "everyone deny delete", locked], { env: process.env }).exitCode
            ).toBe(0);
            const dry = s.execute([]);
            const planPath = /plan: (.+)/.exec(dry.stdout.toString())?.[1] ?? "";
            const applied = s.execute(["--apply", "--plan", planPath]);
            expect({ code: applied.exitCode, err: applied.stderr.toString() }).toEqual({ code: 0, err: "" });
            expect(fs.existsSync(orphan)).toBe(false);
            expect(fs.readdirSync(s.root).filter((name) => name.startsWith(".tmp-reclaim-"))).toEqual([]);
        }
    );

    test("reclaim takes a Claude session's scratch once its process exits, however recent its transcript", () => {
        const s = reclaimFixture();
        const running = "77777777-7777-4777-8777-777777777777";
        const exited = "88888888-8888-4888-8888-888888888888";
        const sessions = join(s.dir, "home", ".claude", "sessions");
        const projects = join(s.dir, "home", ".claude", "projects", "fixture-cwd");
        fs.mkdirSync(sessions, { recursive: true });
        fs.mkdirSync(projects, { recursive: true });
        fs.writeFileSync(
            join(sessions, `${process.pid}.json`),
            SafeJSON.stringify({ pid: process.pid, sessionId: running })
        );
        for (const id of [running, exited]) {
            fs.writeFileSync(join(projects, `${id}.jsonl`), "{}\n");
            fs.mkdirSync(join(s.root, "cc", "fixture-project", id), { recursive: true });
            // A scratch folder that names its session by the first 8 hex digits only.
            fs.mkdirSync(join(s.root, `scratch-${id.slice(0, 8)}`));
        }
        const result = s.execute(["--min-age-hours", "0"]);
        expect({ code: result.exitCode, err: result.stderr.toString() }).toEqual({ code: 0, err: "" });
        const planPath = /plan: (.+)/.exec(result.stdout.toString())?.[1] ?? "";
        const plan = SafeJSON.parse(fs.readFileSync(planPath, "utf8"), { strict: true });
        expect(plan.candidates.map((candidate: { path: string }) => candidate.path).sort()).toEqual(
            [join(s.root, "cc", "fixture-project", exited), join(s.root, `scratch-${exited.slice(0, 8)}`)].sort()
        );
        expect(result.stdout.toString()).toContain('"live-session":2');
    });

    test("reclaim reads SwiftPM package caches as build output in a dead session, and still spares a real clone", () => {
        const s = reclaimFixture();
        // A running session shields every path with its first 8 hex digits, so each session needs its own.
        const running = "91919191-9999-4999-8999-999999999991";
        const swiftpmDead = "92929292-9999-4999-8999-999999999992";
        const cloneDead = "93939393-9999-4999-8999-999999999993";
        const sessions = join(s.dir, "home", ".claude", "sessions");
        const projects = join(s.dir, "home", ".claude", "projects", "fixture-cwd");
        fs.mkdirSync(sessions, { recursive: true });
        fs.mkdirSync(projects, { recursive: true });
        fs.writeFileSync(
            join(sessions, `${process.pid}.json`),
            SafeJSON.stringify({ pid: process.pid, sessionId: running })
        );
        const swiftpmBuild = (id: string) => {
            const build = join(s.root, "cc", "fixture-project", id, "gk-build");
            fs.mkdirSync(join(build, "checkouts", "pkg", ".git"), { recursive: true });
            fs.writeFileSync(join(build, "checkouts", "pkg", ".git", "HEAD"), "ref: refs/heads/main\n");
            fs.writeFileSync(join(build, "workspace-state.json"), "{}");
        };
        swiftpmBuild(running);
        swiftpmBuild(swiftpmDead);
        const clone = join(s.root, "cc", "fixture-project", cloneDead, "clone");
        fs.mkdirSync(join(clone, ".git"), { recursive: true });
        fs.writeFileSync(join(clone, ".git", "HEAD"), "ref: refs/heads/main\n");
        fs.writeFileSync(join(clone, "work.txt"), "uncommitted");
        for (const id of [running, swiftpmDead, cloneDead]) {
            fs.writeFileSync(join(projects, `${id}.jsonl`), "{}\n");
        }

        const result = s.execute(["--min-age-hours", "0"]);
        expect({ code: result.exitCode, err: result.stderr.toString() }).toEqual({ code: 0, err: "" });
        const planPath = /plan: (.+)/.exec(result.stdout.toString())?.[1] ?? "";
        const plan = SafeJSON.parse(fs.readFileSync(planPath, "utf8"), { strict: true });
        expect(plan.candidates.map((candidate: { path: string }) => candidate.path)).toEqual([
            join(s.root, "cc", "fixture-project", swiftpmDead),
        ]);
        expect(result.stdout.toString()).toContain('"live-session":1');
        expect(result.stdout.toString()).toContain('"git-checkout":1');
    });

    test("reclaim reads a SwiftPM build with only repositories/ as build output when its clones borrow from there", () => {
        const s = reclaimFixture();
        const sessions = join(s.dir, "home", ".claude", "sessions");
        const projects = join(s.dir, "home", ".claude", "projects", "fixture-cwd");
        fs.mkdirSync(sessions, { recursive: true });
        fs.mkdirSync(projects, { recursive: true });
        fs.writeFileSync(
            join(sessions, `${process.pid}.json`),
            SafeJSON.stringify({ pid: process.pid, sessionId: "90909090-9999-4999-8999-999999999990" })
        );
        // Distinct first 8 hex digits: the running session above shields every path that holds its own.
        const borrows = "94949494-9999-4999-8999-999999999994";
        const noAlternates = "95959595-9999-4999-8999-999999999995";
        const foreign = "96969696-9999-4999-8999-999999999996";
        const fifo = "92929292-9999-4999-8999-999999999992";
        const linked = "93939393-9999-4999-8999-999999999993";
        // A killed resolve leaves `repositories/` and `checkouts/` before SwiftPM writes any of its state files.
        const interruptedBuild = (id: string, alternates: ((build: string) => string) | null) => {
            const build = join(s.root, "cc", "fixture-project", id, "gk-build");
            const objects = join(build, "repositories", "pkg-0a1b2c3d", "objects");
            const git = join(build, "checkouts", "pkg", ".git");
            fs.mkdirSync(objects, { recursive: true });
            fs.mkdirSync(join(build, "elsewhere", "objects"), { recursive: true });
            fs.mkdirSync(join(git, "objects", "info"), { recursive: true });
            fs.writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n");

            if (alternates) {
                fs.writeFileSync(join(git, "objects", "info", "alternates"), `${alternates(build)}\n`);
            }

            return { build, alternatesPath: join(git, "objects", "info", "alternates") };
        };
        interruptedBuild(borrows, (build) => join(build, "repositories", "pkg-0a1b2c3d", "objects"));
        interruptedBuild(noAlternates, null);
        interruptedBuild(foreign, (build) => join(build, "elsewhere", "objects"));
        // The alternates read comes before scan walks the .git below it: a FIFO there blocked the synchronous read for
        // good (no writer ever comes), past the scan's deadline, and a symlink led the read anywhere.
        const piped = interruptedBuild(fifo, null);
        expect(Bun.spawnSync(["mkfifo", piped.alternatesPath], { env: process.env }).exitCode).toBe(0);
        const viaLink = interruptedBuild(linked, null);
        fs.writeFileSync(
            join(viaLink.build, "alternates"),
            `${join(viaLink.build, "repositories", "pkg-0a1b2c3d", "objects")}\n`
        );
        fs.symlinkSync(join(viaLink.build, "alternates"), viaLink.alternatesPath);
        for (const id of [borrows, noAlternates, foreign, fifo, linked]) {
            fs.writeFileSync(join(projects, `${id}.jsonl`), "{}\n");
        }

        // execute's 5 s timeout is the deadline: a read that blocks on the FIFO ends there with no exit code.
        const result = s.execute(["--min-age-hours", "0"]);
        expect({ code: result.exitCode, err: result.stderr.toString() }).toEqual({ code: 0, err: "" });
        const planPath = /plan: (.+)/.exec(result.stdout.toString())?.[1] ?? "";
        const plan = SafeJSON.parse(fs.readFileSync(planPath, "utf8"), { strict: true });
        expect(plan.candidates.map((candidate: { path: string }) => candidate.path)).toEqual([
            join(s.root, "cc", "fixture-project", borrows),
        ]);
        expect(result.stdout.toString()).toContain('"git-checkout":4');
    });

    test("a killed apply's quarantine still reads a dead session's SwiftPM clones as build output, and the next apply deletes it", () => {
        const s = reclaimFixture();
        const dead = "97979797-9999-4999-8999-999999999997";
        const swiftpmBuild = (build: string) => {
            fs.mkdirSync(join(build, "checkouts", "pkg", ".git"), { recursive: true });
            fs.writeFileSync(join(build, "checkouts", "pkg", ".git", "HEAD"), "ref: refs/heads/main\n");
            fs.writeFileSync(join(build, "workspace-state.json"), "{}");
        };
        const planOf = (result: ReturnType<typeof s.execute>) => {
            expect({ code: result.exitCode, err: result.stderr.toString() }).toEqual({ code: 0, err: "" });
            const planPath = /plan: (.+)/.exec(result.stdout.toString())?.[1] ?? "";
            const plan = SafeJSON.parse(fs.readFileSync(planPath, "utf8"), { strict: true });
            return { planPath, paths: plan.candidates.map((candidate: { path: string }) => candidate.path) };
        };
        const quarantines = () =>
            fs
                .readdirSync(s.root)
                .filter((name) => name.startsWith(".tmp-reclaim-"))
                .sort();
        swiftpmBuild(join(s.root, "cc", "fixture-project", dead, "gk-build"));

        const first = planOf(s.execute(["--min-age-hours", "0"]));
        expect(first.paths).toEqual([join(s.root, "cc", "fixture-project", dead)]);
        // The apply dies as it starts to delete its quarantine; the session folder keeps its cc/ place in there.
        const killed = s.execute(["--apply", "--plan", first.planPath], undefined, {
            TMP_RECLAIM_FIXTURE_KILL_APPLY: "1",
        });
        expect({ code: killed.exitCode, err: killed.stderr.toString() }).toEqual({ code: 9, err: "" });
        expect(quarantines()).toHaveLength(1);
        const orphan = join(s.root, quarantines()[0]);
        const moved = join(orphan, "cc", "fixture-project", dead, "gk-build");
        expect(fs.existsSync(join(moved, "checkouts", "pkg", ".git", "HEAD"))).toBe(true);
        // The killed delete may already have taken SwiftPM's state files.
        fs.rmSync(join(moved, "workspace-state.json"));

        // Controls: a SwiftPM clone in a moved top-level entry, which was never judged as a session's, and a clone
        // under cc/ that is not at SwiftPM's checkouts/<package>/.git.
        const topLevel = join(s.root, ".tmp-reclaim-999999998-Ab12Cd");
        const notCheckout = join(s.root, ".tmp-reclaim-999999997-Ab12Cd");
        fs.mkdirSync(topLevel, { mode: 0o700 });
        swiftpmBuild(join(topLevel, "0-moved-entry", "gk-build"));
        fs.mkdirSync(notCheckout, { mode: 0o700 });
        const plainClone = join(notCheckout, "cc", "fixture-project", "98989898-9999-4999-8999-999999999998", "clone");
        fs.mkdirSync(join(plainClone, ".git"), { recursive: true });

        const recovery = s.execute(["--min-age-hours", "0"]);
        const second = planOf(recovery);
        expect(second.paths).toEqual([orphan]);
        expect(recovery.stdout.toString()).toContain('"git-checkout":2');

        // The quarantine is deleted where it is, not moved into a new one: a recovery apply killed as well leaves it
        // at its place, and the next dry run still lists it (nested in a new quarantine, its clones would leave cc/).
        const killedAgain = s.execute(["--apply", "--plan", second.planPath], undefined, {
            TMP_RECLAIM_FIXTURE_KILL_APPLY: "1",
        });
        expect({ code: killedAgain.exitCode, err: killedAgain.stderr.toString() }).toEqual({ code: 9, err: "" });
        const third = planOf(s.execute(["--min-age-hours", "0"]));
        expect(third.paths).toEqual([orphan]);

        const applied = s.execute(["--apply", "--plan", third.planPath]);
        expect({ code: applied.exitCode, err: applied.stderr.toString() }).toEqual({ code: 0, err: "" });
        expect(applied.stdout.toString()).toContain("removed 1 of 1 planned entries");
        expect(quarantines()).toEqual([basename(notCheckout), basename(topLevel)].sort());
    });

    test("an apply deletes the plan in /tmp/cc it ran and the expired ones, and keeps a fresh one", () => {
        const s = reclaimFixture();
        const plans = join(s.root, "cc");
        fs.mkdirSync(plans);
        const expired = join(plans, "tmp-reclaim-plan-1000.json");
        const fresh = join(plans, "tmp-reclaim-plan-2000.json");
        const other = join(plans, "notes.json");
        for (const file of [expired, fresh, other]) {
            fs.writeFileSync(file, "{}");
        }
        const hourAgo = new Date(Date.now() - 3_600_000);
        fs.utimesSync(expired, hourAgo, hourAgo);
        fs.utimesSync(other, hourAgo, hourAgo);
        const applied = join(plans, "tmp-reclaim-plan-3000.json");
        fs.writeFileSync(applied, SafeJSON.stringify({ createdAt: Date.now(), minAgeHours: 0, candidates: [] }));
        const result = s.execute(["--apply", "--plan", applied]);
        expect({ code: result.exitCode, err: result.stderr.toString() }).toEqual({ code: 0, err: "" });
        expect(fs.readdirSync(plans).sort()).toEqual(["notes.json", "tmp-reclaim-plan-2000.json"]);
        // The plan folder is canonical (/private/tmp/cc on macOS): a plan named through a symlinked folder, as
        // /tmp/cc is there, or by a relative path is the same file and goes too.
        const linked = join(s.dir, "tmp-link");
        fs.symlinkSync(s.root, linked);
        for (const [name, plan, cwd] of [
            ["tmp-reclaim-plan-4000.json", join(linked, "cc", "tmp-reclaim-plan-4000.json"), undefined],
            ["tmp-reclaim-plan-5000.json", "tmp-reclaim-plan-5000.json", plans],
        ] as const) {
            fs.writeFileSync(
                join(plans, name),
                SafeJSON.stringify({ createdAt: Date.now(), minAgeHours: 0, candidates: [] })
            );
            const named = s.execute(["--apply", "--plan", plan], cwd);
            expect({ plan, code: named.exitCode, err: named.stderr.toString() }).toEqual({ plan, code: 0, err: "" });
            expect(fs.readdirSync(plans).sort()).toEqual(["notes.json", "tmp-reclaim-plan-2000.json"]);
        }
    });

    test("reclaim --help and an unknown flag exit before any scan and write no plan", () => {
        const s = reclaimFixture();
        fs.mkdirSync(join(s.root, "dead-scratch"));
        const help = s.execute(["--help"]);
        expect(help.exitCode).toBe(0);
        expect(help.stdout.toString()).toStartWith("usage: bun tmp-reclaim.ts");
        expect(help.stdout.toString()).not.toContain("plan:");
        const typo = s.execute(["--min-age-hour", "0"]);
        expect(typo.exitCode).toBe(1);
        expect(typo.stderr.toString()).toContain("unknown argument --min-age-hour");
        // A value flag never swallows the next option or a missing value: each is a usage error (exit 2).
        for (const args of [
            ["--protect", "--help"],
            ["--protect", "--typo"],
            ["--run", "--help"],
            ["--run", "--bogus"],
            ["--protect"],
        ]) {
            const malformed = s.execute(args);
            expect({ args, code: malformed.exitCode }).toEqual({ args, code: 2 });
            expect(malformed.stderr.toString()).toContain(`✖ ${args[0]} needs `);
            expect(malformed.stderr.toString()).toContain("usage: bun tmp-reclaim.ts");
            expect(malformed.stdout.toString()).not.toContain("plan:");
        }
        const plans = fs.readdirSync(s.root, { recursive: true }).filter((name) => String(name).includes("plan"));
        expect([...plans, ...fs.readdirSync(s.run)]).toEqual([]);
    });

    test("reclaim apply rejects traversal, symlink ancestors and unplanned shapes before deletion", () => {
        const s = reclaimFixture();
        const outside = join(s.dir, "outside");
        fs.mkdirSync(outside);
        fs.mkdirSync(join(outside, "victim"));
        fs.symlinkSync(outside, join(s.root, "linked"));
        fs.mkdirSync(join(s.root, "deep", "victim"), { recursive: true });
        fs.mkdirSync(join(s.root, "cc", "project", "session"), { recursive: true });
        // A session-shaped path whose project folder is a symlink: the shape passes, only the symlink check stops it.
        fs.mkdirSync(join(outside, "project", "session"), { recursive: true });
        fs.symlinkSync(join(outside, "project"), join(s.root, "cc", "linked-project"));
        const ordinary = join(s.root, "ordinary");
        fs.mkdirSync(ordinary);
        const paths = [
            s.root + "/../outside/victim",
            join(s.root, "linked", "victim"),
            join(s.root, "deep", "victim"),
            ordinary,
            join(s.root, "cc", "project", "session"),
            join(s.root, "cc", "linked-project", "session"),
        ];
        const plan = join(s.dir, "plan.json");
        fs.writeFileSync(
            plan,
            SafeJSON.stringify({
                createdAt: Date.now(),
                minAgeHours: 0,
                candidates: paths.map((path) => ({ path, ino: fs.lstatSync(path).ino, bytes: 0, newest: 0 })),
            })
        );
        const result = s.execute(["--apply", "--plan", plan]);
        expect({ code: result.exitCode, err: result.stderr.toString() }).toEqual({ code: 0, err: "" });
        expect(fs.existsSync(join(outside, "victim"))).toBe(true);
        expect(fs.existsSync(join(s.root, "deep", "victim"))).toBe(true);
        expect(fs.existsSync(ordinary)).toBe(false);
        expect(fs.existsSync(join(s.root, "cc", "project", "session"))).toBe(false);
        expect(fs.existsSync(join(outside, "project", "session"))).toBe(true);
        expect(result.stdout.toString()).toContain('"invalid-path":4');
    });

    test("production babysit environment access uses the facade and honors a scoped run override", async () => {
        for (const name of new Bun.Glob("*.ts").scanSync({ cwd: import.meta.dir })) {
            if (!name.endsWith(".test.ts")) {
                expect(fs.readFileSync(join(import.meta.dir, name), "utf8")).not.toMatch(/\b(?:process|Bun)\.env\b/);
            }
        }
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-env-"));
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main: dir }));
        const argv = process.argv;
        process.argv = [process.execPath, "fixture.ts"];
        try {
            await env.testing.withOverrides({ BABYSIT_RUN: dir }, async () => expect(loadRun().dir).toBe(dir));
        } finally {
            process.argv = argv;
        }
    });

    test("turn waits bound the child and preserve inner and supervisor timeout outcomes", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-wait-deadline-"));
        appendEvent(dir, { kind: "steer", worker: "fixture", meta: { sentAt: 1000 } });
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main: dir }));
        const preload = join(dir, "preload.ts");
        for (const mode of ["done", "timeout", "supervisor"]) {
            fs.writeFileSync(
                preload,
                [
                    "const spawn = Bun.spawnSync; Bun.sleep = async () => {};",
                    "Bun.spawnSync = (args, opts) => {",
                    "if (args[0] === 'git') return spawn([process.execPath,'-e','void 0'],opts);",
                    "if (!args.includes('wait') || args[args.indexOf('--timeout')+1] !== '5' || opts.timeout !== 35000) throw new Error('wait lacks absolute/supervisor deadline');",
                    "const result = spawn([process.execPath,'-e','void 0'],opts);",
                    "return {...result,exitCode:" +
                        (mode === "done" ? 0 : 124) +
                        ",signalCode:" +
                        (mode === "supervisor" ? "'SIGTERM'" : "undefined") +
                        ",stdout:Buffer.from(JSON.stringify({outcome:'" +
                        (mode === "done" ? "done" : "timeout") +
                        "',lastText:'fixture done'}))}; };",
                ].join("\n")
            );
            const result = Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "wait-turn.ts"),
                    "--run",
                    dir,
                    "--worker",
                    "fixture",
                    "--timeout",
                    "5",
                ],
                { stdout: "pipe", stderr: "pipe", env: env.getProcessEnv(), timeout: 5000 }
            );
            expect(result.exitCode, result.stderr.toString()).toBe(mode === "done" ? 0 : 124);
            const event = readEvents(dir).at(-1);
            expect(event?.meta?.exit).toBe(mode === "done" ? 0 : 124);
            expect(event?.meta?.outcome).toBe(mode === "done" ? "done" : "timeout");
            if (mode === "supervisor") {
                expect(event?.meta?.error).toBe("wait supervisor deadline expired");
            }
        }
    });

    test("run-wide ledger events retain full text, metadata and attribution like per-PR events", () => {
        const text = Array.from({ length: 12 }, (_, i) => "audit line " + i + " " + "detail ".repeat(12)).join("\n");
        const event = {
            at: "2026-01-01T00:00:00Z",
            kind: "decision" as const,
            round: 3,
            worker: "fixture",
            model: "fixture-model",
            meta: { verdict: "fixed", details: { reason: "fixture" } },
            text,
        };
        const general = renderMarkdown([event]);
        const perPr = renderMarkdown([{ ...event, pr: 1 }]);
        expect(general).toContain(text.trim());
        expect(general).toContain("<details><summary>text");
        expect(general).toContain("**verdict**: fixed");
        expect(general).toContain('"reason":"fixture"');
        expect(general).toContain("round 3 · fixture, fixture-model");
        expect(general.split("## Run-wide events\n\n")[1]).toBe(perPr.split("## PR #1\n\n")[1]);
    });
});

describe("round 8 review regressions", () => {
    test("reclaim judges with one recent lsof listing, reads one more after the last move, and puts back what it shows open", () => {
        for (const mode of ["open", "failure"]) {
            const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-open-after-move-")));
            const root = join(dir, "tmp");
            const run = join(dir, "run");
            const names = [
                "fixture-first",
                "fixture-second",
                ...Array.from({ length: 20 }, (_, index) => `fixture-extra-${index}`),
            ];
            for (const folder of [root, run, ...names.map((name) => join(root, name))]) {
                fs.mkdirSync(folder);
            }
            const second = join(root, "fixture-second");
            fs.writeFileSync(join(second, "held.txt"), "fixture");
            const plan = join(dir, "plan.json");
            const moves = join(dir, "moves.txt");
            const reads = join(dir, "reads.txt");
            const preload = join(dir, "preload.ts");
            fs.writeFileSync(
                plan,
                SafeJSON.stringify({
                    createdAt: Date.now(),
                    minAgeHours: 0,
                    candidates: names.map((name) => ({
                        path: join(root, name),
                        ino: fs.lstatSync(join(root, name)).ino,
                        bytes: 0,
                        newest: 0,
                    })),
                })
            );
            const providers = join(import.meta.dir, "../../../../src/utils/providers/session-paths.ts");
            fs.writeFileSync(
                preload,
                [
                    "import {mock} from 'bun:test'; import * as fs from 'node:fs'; const original = {...fs};",
                    "mock.module('node:fs',()=>({...original,realpathSync:(p)=>p === '/tmp'?" +
                        SafeJSON.stringify(root) +
                        ":original.realpathSync(p),renameSync:(from,to)=>{original.appendFileSync(" +
                        SafeJSON.stringify(moves) +
                        ",from+'\\n');return original.renameSync(from,to);}}));",
                    "mock.module(" +
                        SafeJSON.stringify(providers) +
                        ",()=>({nativeSessionRoots:()=>[],nativeTranscriptMaxDepth:()=>4,nativeHomePath:()=>'/nonexistent-fixture-claude-home'}));",
                    // The first listing shows nothing in the fixtures. The one after the moves shows held.txt where
                    // lsof names it by then, inside this apply's quarantine, or fails in the failure mode.
                    "Bun.spawnSync=()=>{throw new Error('unexpected command');};",
                    "const spawn=Bun.spawn;Bun.spawn=(args,opts)=>{if(args[0] !== '/usr/sbin/lsof') return spawn(args,opts);",
                    "original.appendFileSync(" +
                        SafeJSON.stringify(reads) +
                        ",'x'); const n=original.readFileSync(" +
                        SafeJSON.stringify(reads) +
                        ",'utf8').length;",
                    "if(n >= 2 && " +
                        SafeJSON.stringify(mode) +
                        " === 'failure') return {stdout:'',stderr:'fixture failure',exited:Promise.resolve(1),kill(){}};",
                    "const held=n >= 2 ? original.readdirSync(" +
                        SafeJSON.stringify(root) +
                        ",{recursive:true}).map(String).find((p)=>p.includes('.tmp-reclaim-') && p.endsWith('fixture-second/held.txt')) : undefined;",
                    "const open=held ? " + SafeJSON.stringify(root) + "+'/'+held : '/unrelated-fixture-file';",
                    "return {stdout:'p1\\nn'+open+'\\n',stderr:'',exited:Promise.resolve(0),kill(){}};};",
                ].join("\n")
            );
            const result = Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "tmp-reclaim.ts"),
                    "--apply",
                    "--plan",
                    plan,
                    "--run",
                    run,
                ],
                { stdout: "pipe", stderr: "pipe", env: { ...env.getProcessEnv(), TMPDIR: root }, timeout: 5000 }
            );
            // One listing judged all 22 entries and one more cleared the delete, never one listing per entry.
            expect(fs.readFileSync(reads, "utf8").length).toBe(2);
            expect(fs.readdirSync(root).filter((name) => name.startsWith(".tmp-reclaim-"))).toEqual([]);
            const renames = fs.readFileSync(moves, "utf8").trim().split("\n");
            if (mode === "open") {
                expect(result.exitCode).toBe(0);
                // The held entry is back at its place with its file; every other entry is gone.
                expect(fs.readFileSync(join(second, "held.txt"), "utf8")).toBe("fixture");
                expect(names.filter((name) => fs.existsSync(join(root, name)))).toEqual(["fixture-second"]);
                expect(renames).toHaveLength(names.length + 1);
                expect(result.stdout.toString()).toContain(`removed ${names.length - 1} of ${names.length}`);
                expect(result.stdout.toString()).toContain('"open-file":1');
            } else {
                // No listing after the moves clears nothing: every moved entry goes back and nothing is deleted.
                expect(result.exitCode).toBe(1);
                expect(result.stderr.toString()).toContain("lsof listing incomplete");
                expect(names.filter((name) => fs.existsSync(join(root, name)))).toEqual(names);
                expect(renames).toHaveLength(names.length * 2);
            }
        }
    });

    test("steering delivers the same prompt that was logged when caller and main directories differ", () => {
        const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-steer-path-")));
        const caller = join(dir, "caller");
        const main = join(dir, "main");
        fs.mkdirSync(caller);
        fs.mkdirSync(main);
        const name = "brief with space.md";
        const prompt = join(caller, name);
        fs.writeFileSync(prompt, "correct caller prompt");
        fs.writeFileSync(join(main, name), "different main prompt");
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main }));
        const preload = join(dir, "preload.ts");
        const received = join(dir, "received.json");
        fs.writeFileSync(
            preload,
            [
                "import {mock} from 'bun:test';import {readFileSync,writeFileSync} from 'node:fs'; import {resolve} from 'node:path';",
                "mock.module(" +
                    SafeJSON.stringify(join(import.meta.dir, "../../../../src/ai/commands/agent/wait.ts")) +
                    ",()=>({readTurnBaseline:async()=>null}));",
                "Bun.spawnSync=(args,opts)=>{if(args[0] === 'git') return {exitCode:0,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)};",
                "if(!args.includes('steer')) throw new Error('unexpected command');const file=args[args.indexOf('--prompt-file')+1];",
                "writeFileSync(" +
                    SafeJSON.stringify(received) +
                    ",JSON.stringify({file,text:readFileSync(resolve(opts.cwd,file),'utf8')}));return {exitCode:0,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)};};",
                "mock.module(" +
                    SafeJSON.stringify(join(import.meta.dir, "../../../../src/utils/cli/index.ts")) +
                    ",()=>({execTool:async(args,opts)=>{const p=Bun.spawnSync(args,opts);return {success:p.exitCode===0,exitCode:p.exitCode,stdout:'',stderr:''};}}));",
            ].join("\n")
        );
        for (const file of [name, prompt]) {
            const result = Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "steer.ts"),
                    "--run",
                    dir,
                    "--worker",
                    "fixture",
                    "--file",
                    file,
                ],
                { cwd: caller, stdout: "pipe", stderr: "pipe", env: env.getProcessEnv(), timeout: 5000 }
            );
            expect(result.exitCode, result.stderr.toString()).toBe(0);
            expect(SafeJSON.parse(fs.readFileSync(received, "utf8"), { strict: true })).toEqual({
                file: prompt,
                text: "correct caller prompt",
            });
            expect(readEvents(dir).at(-1)?.text).toBe("correct caller prompt");
        }
    });
});

describe("round 10 review regressions", () => {
    test("explicit protected paths shield ancestor candidates through canonical, alias and relative spellings", () => {
        for (const spelling of ["canonical", "alias", "relative", "exact"]) {
            const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-protected-path-")));
            const root = join(dir, "tmp");
            const run = join(dir, "run");
            const candidate = join(root, "candidate-box");
            const neighbor = join(root, "candidate-box-other");
            const session = join(root, "session-feedbeef");
            // A folder named like the protected id in the cwd must not turn the id into a path protection only.
            const sameName = join(root, "feedbeef");
            for (const folder of [root, run, candidate, join(candidate, "keep"), neighbor, session, sameName]) {
                fs.mkdirSync(folder);
            }
            const protectedPath =
                spelling === "alias"
                    ? "/tmp/candidate-box/keep"
                    : spelling === "relative"
                      ? "candidate-box/keep"
                      : spelling === "exact"
                        ? candidate
                        : join(candidate, "keep");
            const preload = join(dir, "preload.ts");
            const providers = join(import.meta.dir, "../../../../src/utils/providers/session-paths.ts");
            fs.writeFileSync(
                preload,
                [
                    "import {mock} from 'bun:test'; import * as fs from 'node:fs'; const original={...fs};",
                    "mock.module('node:fs',()=>({...original,realpathSync:(p)=>p === '/tmp'?" +
                        SafeJSON.stringify(root) +
                        ":original.realpathSync(p)}));",
                    "mock.module(" +
                        SafeJSON.stringify(providers) +
                        ",()=>({nativeSessionRoots:()=>[],nativeTranscriptMaxDepth:()=>4,nativeHomePath:()=>'/nonexistent-fixture-claude-home'}));",
                    "Bun.spawnSync=()=>{throw new Error('unexpected command');};",
                    "const spawn=Bun.spawn;Bun.spawn=(args,opts)=>args[0] !== '/usr/sbin/lsof' ? spawn(args,opts) : {stdout:'p1\\nn/unrelated-fixture-file',stderr:'',exited:Promise.resolve(0),kill(){}};",
                ].join("\n")
            );
            const execute = (args: string[]) =>
                Bun.spawnSync(
                    [
                        process.execPath,
                        "--preload",
                        preload,
                        join(import.meta.dir, "tmp-reclaim.ts"),
                        "--run",
                        run,
                        "--protect",
                        protectedPath,
                        "--protect",
                        "feedbeef",
                        ...args,
                    ],
                    {
                        cwd: root,
                        stdout: "pipe",
                        stderr: "pipe",
                        env: { ...env.getProcessEnv(), TMPDIR: root },
                        timeout: 5000,
                    }
                );
            const dry = execute(["--min-age-hours", "0"]);
            expect(dry.exitCode, dry.stderr.toString()).toBe(0);
            const dryPlan = /plan: (.+)/.exec(dry.stdout.toString())?.[1] ?? "";
            const planned = SafeJSON.parse(fs.readFileSync(dryPlan, "utf8"), { strict: true });
            expect(planned.candidates.map((c: { path: string }) => c.path)).toEqual([neighbor]);
            const plan = join(dir, "apply.json");
            fs.writeFileSync(
                plan,
                SafeJSON.stringify({
                    createdAt: Date.now(),
                    minAgeHours: 0,
                    candidates: [candidate, neighbor, session].map((path) => ({
                        path,
                        ino: fs.lstatSync(path).ino,
                        bytes: 0,
                        newest: 0,
                    })),
                })
            );
            const applied = execute(["--apply", "--plan", plan]);
            expect(applied.exitCode, applied.stderr.toString()).toBe(0);
            expect(fs.existsSync(join(candidate, "keep"))).toBe(true);
            expect(fs.existsSync(session)).toBe(true);
            expect(fs.existsSync(neighbor)).toBe(false);
        }
    });

    test("saved waits retain done, failed, stalled and timeout statuses and reject malformed reports", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-saved-wait-"));
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main: dir }));
        const preload = join(dir, "preload.ts");
        fs.writeFileSync(
            preload,
            "Bun.spawnSync=(args)=>{if(args[0] !== 'git') throw new Error('saved waits must not launch workers');return {exitCode:0,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)};};\n"
        );
        const reports = [
            {
                raw: SafeJSON.stringify({ outcome: "done", error: null, lastText: "fixture done" }),
                code: 0,
                outcome: "done",
            },
            {
                raw: SafeJSON.stringify({ outcome: "stalled", error: null, lastText: "fixture stalled" }),
                code: 3,
                outcome: "stalled",
            },
            {
                raw: SafeJSON.stringify({ outcome: "timeout", error: null, lastText: "fixture timeout" }),
                code: 124,
                outcome: "timeout",
            },
            {
                raw: SafeJSON.stringify({ outcome: "done", error: "fixture failed", lastText: "" }),
                code: 4,
                outcome: "done",
            },
            ...[
                "{broken",
                "{}",
                "null",
                "[]",
                '{"outcome":"unknown"}',
                '{"outcome":"done","error":false}',
                '{"outcome":"done","lastText":7}',
            ].map((raw) => ({ raw, code: 1, outcome: "error" })),
        ];
        for (const [index, report] of reports.entries()) {
            const saved = join(dir, "wait-" + index + ".json");
            fs.writeFileSync(saved, report.raw);
            const result = Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "wait-turn.ts"),
                    "--run",
                    dir,
                    "--worker",
                    "fixture",
                    "--from-file",
                    saved,
                ],
                { stdout: "pipe", stderr: "pipe", env: env.getProcessEnv(), timeout: 5000 }
            );
            expect(result.exitCode, result.stderr.toString()).toBe(report.code);
            const event = readEvents(dir).at(-1);
            expect(event?.meta?.exit).toBe(report.code);
            expect(event?.meta?.outcome).toBe(report.outcome);
        }
    });

    test("a recovered ledger line and invalid timestamp render with an explicit unknown time", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-ledger-recovery-"));
        appendEvent(dir, { kind: "note", at: "2026-01-01T00:00:00Z", text: "valid before" });
        fs.appendFileSync(join(dir, "ledger.jsonl"), "{truncated append\n");
        appendEvent(dir, { kind: "note", at: "not-a-time", text: "invalid timestamp survives" });
        appendEvent(dir, { kind: "note", at: "2026-01-01T00:01:00Z", text: "valid after" });
        const events = readEvents(dir);
        const rendered = renderMarkdown(events);
        expect(rendered).toContain("(unreadable ledger line) {truncated append");
        expect(rendered).toContain("unknown time");
        expect(rendered).toContain("invalid timestamp survives");
        expect(rendered).toContain("valid before");
        expect(rendered).toContain("valid after");
        expect(rendered).toContain("01:00:00");
        expect(renderMarkdown([{ at: "", kind: "note", pr: 1, text: "per-PR recovered note" }])).toContain(
            "unknown time"
        );
    });
});

describe("round 18 review regressions", () => {
    test("both Swift plant runs use the shared slot with a bounded acquisition deadline", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-swift-plant-slot-"));
        const source = join(dir, "source.ts");
        fs.writeFileSync(source, "fixed\n");
        fs.mkdirSync(join(dir, "Package"));
        const calls = join(dir, "calls.jsonl");
        const preload = join(dir, "preload.ts");
        fs.writeFileSync(
            preload,
            [
                "import {appendFileSync,readFileSync} from 'node:fs';const source=" + SafeJSON.stringify(source) + ";",
                "const result=(code,out='')=>({exitCode:code,stdout:Buffer.from(out),stderr:Buffer.alloc(0)});",
                "Bun.spawnSync=(args,opts)=>{if(args[0] === 'git') return result(0,args[1] === 'show'?'old\\n':'');",
                "if(!args.includes('swift') || !args.includes('test')) throw new Error('unexpected command');appendFileSync(" +
                    SafeJSON.stringify(calls) +
                    ",JSON.stringify({args,cwd:opts.cwd})+'\\n');const failed=readFileSync(source,'utf8') === 'old\\n';return result(failed?1:0,'Executed 1 test, with '+(failed?1:0)+' failures (0 unexpected)\\n');};",
            ].join("\n")
        );
        const result = Bun.spawnSync(
            [
                process.execPath,
                "--preload",
                preload,
                join(import.meta.dir, "plant.ts"),
                "--wt",
                dir,
                "--file",
                "source.ts",
                "--swift-package",
                "Package",
                "--swift-filter",
                "FixtureSuite",
            ],
            { stdout: "pipe", stderr: "pipe", env: { ...env.getProcessEnv(), TMPDIR: dir }, timeout: 5000 }
        );
        expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
        const recorded = fs
            .readFileSync(calls, "utf8")
            .trim()
            .split("\n")
            .map((line) => SafeJSON.parse(line, { strict: true }));
        expect(recorded).toHaveLength(2);
        for (const call of recorded) {
            expect(call).toEqual({
                args: [
                    "bun",
                    join(import.meta.dir, "swift-slot.ts"),
                    "--wait-minutes",
                    "40",
                    "--run-minutes",
                    "60",
                    "--",
                    "swift",
                    "test",
                    "--filter",
                    "FixtureSuite",
                ],
                cwd: join(dir, "Package"),
            });
        }
        expect(fs.readFileSync(source, "utf8")).toBe("fixed\n");
    });

    test("a signalled Swift supervisor retains its slot while its child remains alive", async () => {
        for (const signal of ["SIGTERM", "SIGINT"] as const) {
            const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-slot-signal-")));
            const ready = join(dir, "ready");
            const received = join(dir, "received");
            const probe = join(dir, "probe");
            const alive = join(dir, "alive");
            const release = join(dir, "release");
            const ended = join(dir, "ended");
            const preload = join(dir, "preload.ts");
            const processes = join(import.meta.dir, "../../../../src/utils/process/processes.ts");
            fs.writeFileSync(
                preload,
                "import {mock} from 'bun:test';mock.module(" +
                    SafeJSON.stringify(processes) +
                    ",()=>({listProcesses:()=>[]}));"
            );
            const childCode = [
                "import {writeFileSync} from 'node:fs';import {waitForPath} from " +
                    SafeJSON.stringify(join(import.meta.dir, "../../../../src/utils/fs/watcher.ts")) +
                    ";",
                ...["SIGTERM", "SIGINT"].map(
                    (sig) =>
                        "process.on('" +
                        sig +
                        "',()=>writeFileSync(" +
                        SafeJSON.stringify(received) +
                        ",'" +
                        sig +
                        "'));"
                ),
                "writeFileSync(" +
                    SafeJSON.stringify(ready) +
                    ",'ready');await waitForPath(" +
                    SafeJSON.stringify(probe) +
                    ",{timeoutMs:4000});writeFileSync(" +
                    SafeJSON.stringify(alive) +
                    ",'child alive after supervisor signal');await waitForPath(" +
                    SafeJSON.stringify(release) +
                    ",{timeoutMs:4000});writeFileSync(" +
                    SafeJSON.stringify(ended) +
                    ",'exited');process.exit(0);",
            ].join("\n");
            const supervisor = Bun.spawn(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "swift-slot.ts"),
                    "--wait-minutes",
                    "1",
                    "--",
                    process.execPath,
                    "-e",
                    childCode,
                ],
                { stdin: "ignore", stdout: "ignore", stderr: "pipe", env: { ...env.getProcessEnv(), TMPDIR: dir } }
            );
            try {
                expect(await waitForPath(ready, { timeoutMs: 3000 })).toBe(true);
                supervisor.kill(signal);
                const controller = new AbortController();
                try {
                    await Promise.race([
                        supervisor.exited,
                        waitForPath(received, { timeoutMs: 2500, signal: controller.signal }),
                    ]);
                } finally {
                    controller.abort();
                }
                fs.writeFileSync(probe, "probe");
                expect(await waitForPath(alive, { timeoutMs: 2000 })).toBe(true);
                expect(fs.existsSync(ended)).toBe(false);
                const contenderCode =
                    "import {trySwiftSlot} from " +
                    SafeJSON.stringify(join(import.meta.dir, "swift-slot.ts")) +
                    ";const release=trySwiftSlot(" +
                    SafeJSON.stringify(join(dir, "genesis-swift-slot.lock")) +
                    ");console.log(release?'held':'busy');release?.();";
                const contender = Bun.spawnSync([process.execPath, "-e", contenderCode], {
                    stdout: "pipe",
                    stderr: "pipe",
                    env: env.getProcessEnv(),
                    timeout: 3000,
                });
                expect(contender.exitCode, contender.stderr.toString()).toBe(0);
                expect(contender.stdout.toString().trim()).toBe("busy");
                expect(fs.readFileSync(received, "utf8")).toBe(signal);
                expect(supervisor.exitCode).toBeNull();
                fs.writeFileSync(release, "release");
                expect(await supervisor.exited).toBe(signal === "SIGTERM" ? 143 : 130);
            } finally {
                fs.writeFileSync(probe, "cleanup");
                fs.writeFileSync(release, "cleanup");
                await waitForPath(ended, { timeoutMs: 4500 });
                if (supervisor.exitCode === null) {
                    supervisor.kill("SIGKILL");
                }
                await supervisor.exited;
            }
            const reacquired = trySwiftSlot(join(dir, "genesis-swift-slot.lock"));
            expect(reacquired).not.toBeNull();
            reacquired?.();
        }
    }, 15000);
});

describe("round 17 review regressions", () => {
    test("landing refuses staged, unstaged and unreadable status before moving HEAD", () => {
        for (const mode of ["staged", "unstaged", "status-error", "clean"]) {
            const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-landing-dirty-")));
            const wt = join(dir, "worker");
            fs.mkdirSync(wt);
            const git = (...args: string[]) => {
                const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], {
                    cwd: wt,
                    stdout: "pipe",
                    stderr: "pipe",
                    env: env.getProcessEnv(),
                });
                expect(result.exitCode, result.stderr.toString()).toBe(0);
                return result.stdout.toString();
            };
            git("init", "-q");
            git("config", "user.name", "Fixture");
            git("config", "user.email", "fixture@example.com");
            fs.writeFileSync(join(wt, "local.txt"), "base\n");
            git("add", "--", "local.txt");
            git("commit", "-qm", "base");
            git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD").trim());
            for (const [i, message] of [
                "feat(tools): fixture",
                "fix(tools): #1 followup - first",
                "fix(tools): #1 followup - second",
            ].entries()) {
                fs.writeFileSync(join(wt, "feature.txt"), String(i));
                git("add", "--", "feature.txt");
                git("commit", "-qm", message);
            }
            git("update-ref", "refs/remotes/origin/pr-head", git("rev-parse", "HEAD").trim());
            if (mode === "staged") {
                fs.writeFileSync(join(wt, "local.txt"), "staged work\n");
                git("add", "--", "local.txt");
                fs.appendFileSync(join(wt, "local.txt"), "unstaged work\n");
            } else if (mode === "unstaged") {
                fs.writeFileSync(join(wt, "local.txt"), "unstaged work\n");
            }
            const before = {
                head: git("rev-parse", "HEAD"),
                branch: git("symbolic-ref", "HEAD"),
                index: git("diff", "--cached", "--binary"),
                working: git("diff", "--binary"),
                text: fs.readFileSync(join(wt, "local.txt"), "utf8"),
            };
            fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "genesiscz/GenesisTools", main: wt }));
            const moved = join(dir, "moves.txt");
            const preload = join(dir, "preload.ts");
            fs.writeFileSync(
                preload,
                [
                    "import {appendFileSync} from 'node:fs';const spawn=Bun.spawnSync;const mode=" +
                        SafeJSON.stringify(mode) +
                        ";",
                    "const result=(code,out='')=>({exitCode:code,stdout:Buffer.from(out),stderr:Buffer.alloc(0)});",
                    'Bun.spawnSync=(args,opts)=>{if(args[0] === \'gh\') {if(args[1] !== \'pr\' || args[2] !== \'view\') throw new Error(\'no GitHub writes\');return result(0,\'{"headRefName":"pr-head","baseRefName":"main","state":"OPEN"}\');}',
                    "if(args[0] === 'git') {if(args.includes('fetch')) return result(0);if(args.includes('status') && mode === 'status-error') return result(2,'fixture status failed');if(args.some(arg=>['checkout','reset','commit'].includes(arg))) appendFileSync(" +
                        SafeJSON.stringify(moved) +
                        ",'move\\n');if(args.includes('push')) throw new Error('no push');return spawn(args,opts);}",
                    "if(args[0] === 'bun' && args[1] === 'scripts/git/check-commits.ts') return result(0);throw new Error('unexpected command');};",
                ].join("\n")
            );
            const result = Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "land.ts"),
                    "--run",
                    dir,
                    "--wt",
                    wt,
                    "--pr",
                    "1",
                ],
                { stdout: "pipe", stderr: "pipe", env: env.getProcessEnv(), timeout: 10000 }
            );
            expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(mode === "clean" ? 0 : 1);
            if (mode === "clean") {
                expect(result.stdout.toString()).toContain("dry:");
            } else {
                expect(result.stderr.toString()).toContain(mode === "status-error" ? "status" : "uncommitted");
                expect(fs.existsSync(moved)).toBe(false);
                expect(git("rev-parse", "HEAD")).toBe(before.head);
                expect(git("symbolic-ref", "HEAD")).toBe(before.branch);
                expect(git("diff", "--cached", "--binary")).toBe(before.index);
                expect(git("diff", "--binary")).toBe(before.working);
                expect(fs.readFileSync(join(wt, "local.txt"), "utf8")).toBe(before.text);
            }
        }
    });
});

describe("round 16 review regressions", () => {
    test("disk watcher expires, bounds df and still reports low space and query failures", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-df-expiry-"));
        for (const mode of ["expiry", "default", "blocked", "low", "failure", "invalid", "bad-lifetime"]) {
            const preload = join(dir, "preload.ts");
            const facts = join(dir, "facts.json");
            fs.writeFileSync(
                preload,
                [
                    "import {writeFileSync} from 'node:fs';const mode=" +
                        SafeJSON.stringify(mode) +
                        ";let now=0;const calls=[],sleeps=[];",
                    "Date.now=()=>now;const lifetime=mode === 'default'?1800000:60;",
                    "Bun.sleep=async(ms)=>{sleeps.push(ms);now+=ms;if(now>lifetime+1) throw new Error('fixture: watcher missed its deadline');};",
                    "Bun.spawnSync=(args,opts)=>{if(args[0] !== 'df') throw new Error('unexpected command');calls.push(opts.timeout??null);if(mode === 'blocked') now+=opts.timeout??1000;return {exitCode:mode === 'failure'||mode === 'blocked'?1:0,stderr:Buffer.from('fixture df error'),stdout:Buffer.from(mode === 'invalid'?'bad output':'Filesystem 1K-blocks Used Available Capacity Mounted\\nfixture 100 0 '+(mode === 'low'?1048576:104857600)+' 0% /\\n')};};",
                    "process.on('exit',()=>writeFileSync(" +
                        SafeJSON.stringify(facts) +
                        ",JSON.stringify({calls,sleeps,now})));",
                ].join("\n")
            );
            const flags = mode === "default" ? [] : ["--for", mode === "bad-lifetime" ? "Infinity" : "0.001"];
            const result = Bun.spawnSync(
                [process.execPath, "--preload", preload, join(import.meta.dir, "df-watch.ts"), ...flags],
                { stdout: "pipe", stderr: "pipe", env: env.getProcessEnv(), timeout: 5000 }
            );
            const expected = ["expiry", "default", "blocked"].includes(mode)
                ? 124
                : mode === "low"
                  ? 0
                  : mode === "bad-lifetime"
                    ? 2
                    : 1;
            expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(expected);
            const seen = SafeJSON.parse(fs.readFileSync(facts, "utf8"), { strict: true }) as {
                calls: number[];
                sleeps: number[];
                now: number;
            };
            if (mode === "bad-lifetime") {
                expect(seen.calls).toEqual([]);
                continue;
            }
            expect(seen.calls.length).toBeGreaterThan(0);
            expect(seen.calls.every((timeout) => timeout > 0 && timeout <= 30000)).toBe(true);
            if (mode === "expiry") {
                expect(seen.calls).toEqual([60]);
                expect(seen.sleeps).toEqual([60]);
                expect(result.stdout.toString()).toContain("expired");
            }
            if (mode === "low") {
                expect(result.stdout.toString()).toContain("LOW DISK");
                expect(seen.sleeps).toEqual([]);
            }
        }
    });
});

describe("round 15 review regressions", () => {
    test("generated non-Codex Swift briefs use the kernel slot for build and test", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-swift-brief-"));
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main: dir }));
        const preload = join(dir, "preload.ts");
        fs.writeFileSync(
            preload,
            "Bun.spawnSync=(args)=>{if(args[0] !== 'gh' && args[0] !== 'git') throw new Error('unexpected command');const value=args[0] === 'git' ? '' : args[1] === 'pr' ? '" +
                SafeJSON.stringify({
                    number: 1,
                    title: "Fixture",
                    headRefName: "fixture",
                    baseRefName: "main",
                    changedFiles: 63,
                }) +
                "' : args[2].includes('/pulls') ? '[[]]' : 'main';return {exitCode:0,stdout:Buffer.from(value),stderr:Buffer.alloc(0)};};"
        );
        for (const worker of ["grok", "codex"]) {
            const out = join(dir, "brief.md");
            const result = Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "fill-brief.ts"),
                    "--run",
                    dir,
                    "--pr",
                    "1",
                    "--worker",
                    worker,
                    "--model",
                    "fixture model",
                    "--swift",
                    "--out",
                    out,
                ],
                { stdout: "pipe", stderr: "pipe", env: env.getProcessEnv(), timeout: 5000 }
            );
            expect(result.exitCode, result.stderr.toString()).toBe(0);
            const brief = fs.readFileSync(out, "utf8");
            if (worker === "grok") {
                expect(brief).toContain("swift-slot.ts --wait-minutes 40 -- swift build");
                expect(brief).toContain("swift-slot.ts --wait-minutes 40 -- swift test --filter");
                expect(brief).not.toContain("while ps");
            } else {
                expect(brief).toContain("do NOT run `swift build` or `swift test`");
            }
        }
    });

    test("reclaim rejects invalid CLI and plan age thresholds before scanning or deleting", () => {
        const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-age-input-")));
        const root = join(dir, "tmp");
        const run = join(dir, "run");
        const candidate = join(root, "fixture-candidate");
        fs.mkdirSync(candidate, { recursive: true });
        fs.mkdirSync(run);
        fs.writeFileSync(join(candidate, "keep"), "fixture");
        const providers = join(import.meta.dir, "../../../../src/utils/providers/session-paths.ts");
        const preload = join(dir, "preload.ts");
        const scanned = join(dir, "scanned");
        fs.writeFileSync(
            preload,
            [
                "import {mock} from 'bun:test';import * as fs from 'node:fs';const original={...fs};",
                "mock.module('node:fs',()=>({...original,realpathSync:(p)=>p === '/tmp'?" +
                    SafeJSON.stringify(root) +
                    ":original.realpathSync(p),renameSync:()=>{throw new Error('unsafe rename reached');}}));",
                "mock.module(" +
                    SafeJSON.stringify(providers) +
                    ",()=>({nativeSessionRoots:()=>[],nativeTranscriptMaxDepth:()=>4,nativeHomePath:()=>'/nonexistent-fixture-claude-home'}));",
                "Bun.spawnSync=()=>{original.writeFileSync(" +
                    SafeJSON.stringify(scanned) +
                    ",'scanned');return {exitCode:0,stdout:Buffer.from('p1\\nn/unrelated-fixture-file\\n'),stderr:Buffer.alloc(0)};};",
                "const spawn=Bun.spawn;Bun.spawn=(args,opts)=>{if(args[0] !== '/usr/sbin/lsof') return spawn(args,opts);original.writeFileSync(" +
                    SafeJSON.stringify(scanned) +
                    ",'scanned');return {stdout:'p1\\nn/unrelated-fixture-file\\n',stderr:'',exited:Promise.resolve(0),kill(){}};};",
            ].join("\n")
        );
        const execute = (args: string[]) =>
            Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "tmp-reclaim.ts"),
                    "--run",
                    run,
                    ...args,
                ],
                { stdout: "pipe", stderr: "pipe", env: { ...env.getProcessEnv(), TMPDIR: root }, timeout: 5000 }
            );
        for (const option of ["--min-age-hours", "--live-hours"]) {
            for (const value of ["six", "NaN", "Infinity", "-1", ""]) {
                const result = execute([option, value]);
                expect(result.exitCode, option + " " + value).not.toBe(0);
                expect(result.stderr.toString()).toContain("finite nonnegative");
                expect(fs.existsSync(scanned)).toBe(false);
            }
        }
        const plan = join(dir, "plan.json");
        for (const age of [null, "6", -1, "six"]) {
            fs.writeFileSync(
                plan,
                SafeJSON.stringify({
                    createdAt: Date.now(),
                    minAgeHours: age,
                    candidates: [{ path: candidate, ino: fs.lstatSync(candidate).ino, bytes: 0, newest: 0 }],
                })
            );
            const result = execute(["--apply", "--plan", plan]);
            expect(result.exitCode, String(age)).not.toBe(0);
            expect(result.stderr.toString()).toContain("finite nonnegative");
            expect(fs.existsSync(scanned)).toBe(false);
            expect(fs.readFileSync(join(candidate, "keep"), "utf8")).toBe("fixture");
        }
        const valid = execute(["--min-age-hours", "0", "--live-hours", "0"]);
        expect(valid.exitCode, valid.stderr.toString()).toBe(0);
        expect(fs.existsSync(scanned)).toBe(true);
    });
});

describe("round 14 review regressions", () => {
    test("native linking resolves relative checkout roots before storing symlink targets", () => {
        for (const relativePaths of [true, false]) {
            const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-native-relative-")));
            const main = join(dir, "main");
            const worker = join(dir, "worker");
            const suffix = "node_modules/fixture/nested/binding.node";
            const payload = Buffer.alloc(8192);
            Buffer.from("cffaedfe", "hex").copy(payload);
            for (const checkout of [main, worker]) {
                fs.mkdirSync(join(checkout, "node_modules/fixture/nested"), { recursive: true });
                fs.writeFileSync(join(checkout, suffix), payload);
            }
            const result = Bun.spawnSync(
                [
                    process.execPath,
                    join(import.meta.dir, "link-native.ts"),
                    "--main",
                    relativePaths ? "." : main,
                    relativePaths ? "../worker" : worker,
                ],
                { cwd: main, stdout: "pipe", stderr: "pipe", env: env.getProcessEnv(), timeout: 5000 }
            );
            expect(result.exitCode, result.stderr.toString()).toBe(0);
            expect(result.stdout.toString()).toContain("linked 1 native files");
            expect(fs.lstatSync(join(worker, suffix)).isSymbolicLink()).toBe(true);
            expect(fs.readlinkSync(join(worker, suffix))).toBe(join(main, suffix));
            expect(fs.readFileSync(join(worker, suffix))).toEqual(payload);
        }
    });
});

describe("round 12 review regressions", () => {
    test("reclaim refuses incomplete metadata scans during planning and apply", () => {
        for (const code of ["EACCES", "EIO", "ENOENT", "healthy"]) {
            const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-stat-safety-")));
            const root = join(dir, "tmp");
            const run = join(dir, "run");
            const candidate = join(root, "fixture-candidate");
            const neighbor = join(root, "fixture-neighbor");
            fs.mkdirSync(candidate, { recursive: true });
            fs.mkdirSync(neighbor);
            fs.mkdirSync(run);
            const unreadable = join(candidate, "entry");
            fs.writeFileSync(unreadable, "keep");
            const moves = join(dir, "moves.txt");
            const preload = join(dir, "preload.ts");
            const providers = join(import.meta.dir, "../../../../src/utils/providers/session-paths.ts");
            fs.writeFileSync(
                preload,
                [
                    "import {mock} from 'bun:test'; import * as fs from 'node:fs'; const original={...fs};",
                    "const target=" + SafeJSON.stringify(unreadable) + ",code=" + SafeJSON.stringify(code) + ";",
                    "mock.module('node:fs',()=>({...original,realpathSync:(p)=>p === '/tmp'?" +
                        SafeJSON.stringify(root) +
                        ":original.realpathSync(p),",
                    "lstatSync:(p,...args)=>{if(p === target && code !== 'healthy') throw Object.assign(new Error('fixture stat error'),{code});return original.lstatSync(p,...args);},",
                    "renameSync:(from,to)=>{original.appendFileSync(" +
                        SafeJSON.stringify(moves) +
                        ",from+'\\n');if(from === " +
                        SafeJSON.stringify(candidate) +
                        " && code !== 'healthy') throw new Error('unsafe rename reached');return original.renameSync(from,to);}}));",
                    "mock.module(" +
                        SafeJSON.stringify(providers) +
                        ",()=>({nativeSessionRoots:()=>[],nativeTranscriptMaxDepth:()=>4,nativeHomePath:()=>'/nonexistent-fixture-claude-home'}));",
                    "Bun.spawnSync=()=>{throw new Error('unexpected command');};",
                    "const spawn=Bun.spawn;Bun.spawn=(args,opts)=>args[0] !== '/usr/sbin/lsof' ? spawn(args,opts) : {stdout:'p1\\nn/unrelated-fixture-file\\n',stderr:'',exited:Promise.resolve(0),kill(){}};",
                ].join("\n")
            );
            const execute = (args: string[]) =>
                Bun.spawnSync(
                    [
                        process.execPath,
                        "--preload",
                        preload,
                        join(import.meta.dir, "tmp-reclaim.ts"),
                        "--run",
                        run,
                        ...args,
                    ],
                    { stdout: "pipe", stderr: "pipe", env: { ...env.getProcessEnv(), TMPDIR: root }, timeout: 5000 }
                );
            const dry = execute(["--min-age-hours", "0"]);
            expect(dry.exitCode, dry.stderr.toString()).toBe(0);
            const planPath = /plan: (.+)/.exec(dry.stdout.toString())?.[1] ?? "";
            const planned = SafeJSON.parse(fs.readFileSync(planPath, "utf8"), { strict: true });
            expect(planned.candidates.map((c: { path: string }) => c.path).sort()).toEqual(
                (code === "healthy" ? [candidate, neighbor] : [neighbor]).sort()
            );
            const plan = join(dir, "apply.json");
            fs.writeFileSync(
                plan,
                SafeJSON.stringify({
                    createdAt: Date.now(),
                    minAgeHours: 0,
                    candidates: [candidate, neighbor].map((path) => ({
                        path,
                        ino: fs.lstatSync(path).ino,
                        bytes: 0,
                        newest: 0,
                    })),
                })
            );
            const applied = execute(["--apply", "--plan", plan]);
            expect(applied.exitCode, applied.stderr.toString()).toBe(0);
            expect(fs.readFileSync(moves, "utf8").trim().split("\n")).toEqual(
                code === "healthy" ? [candidate, neighbor] : [neighbor]
            );
            expect(fs.existsSync(candidate)).toBe(code !== "healthy");
            expect(fs.existsSync(neighbor)).toBe(false);
            if (code !== "healthy") {
                expect(applied.stdout.toString()).toContain('"unreadable":1');
            }
        }
    });
});

describe("round 11 review regressions", () => {
    test("setup preserves clean detached worker commits, permits published heads and refuses unverifiable ancestry", () => {
        for (const mode of ["unpublished", "equal", "behind", "unverifiable", "restacked"]) {
            const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-setup-history-")));
            const worktrees = join(dir, "workers");
            const wt = join(worktrees, "bs-1");
            fs.mkdirSync(wt, { recursive: true });
            const git = (...args: string[]) => {
                const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], {
                    cwd: wt,
                    stdout: "pipe",
                    stderr: "pipe",
                    env: env.getProcessEnv(),
                });
                expect(result.exitCode, result.stderr.toString()).toBe(0);
                return result.stdout.toString().trim();
            };
            git("init", "-q");
            git("config", "user.name", "Fixture");
            git("config", "user.email", "fixture@example.com");
            fs.writeFileSync(join(wt, "fixture.txt"), "base\n");
            git("add", "--", "fixture.txt");
            git("commit", "-qm", "fixture base");
            const base = git("rev-parse", "HEAD");
            fs.writeFileSync(join(wt, "fixture.txt"), "worker fix\n");
            git("add", "--", "fixture.txt");
            git("commit", "-qm", "fixture worker fix");
            const worker = git("rev-parse", "HEAD");
            let remote = mode === "unpublished" ? base : worker;
            if (mode === "restacked") {
                // The PR head was rebased onto a moved base: the worker's patch is there, its commit is not.
                git("checkout", "-q", "--detach", base);
                fs.writeFileSync(join(wt, "other.txt"), "base moved\n");
                git("add", "--", "other.txt");
                git("commit", "-qm", "fixture base moved");
                fs.writeFileSync(join(wt, "fixture.txt"), "worker fix\n");
                git("add", "--", "fixture.txt");
                git("commit", "-qm", "fixture worker fix");
                remote = git("rev-parse", "HEAD");
            }
            if (mode !== "unverifiable") {
                git("update-ref", "refs/remotes/origin/pr-head", remote);
            }
            git("checkout", "-q", "--detach", mode === "behind" ? base : worker);
            const before = git("rev-parse", "HEAD");
            expect(git("status", "--porcelain", "--untracked-files=no")).toBe("");
            fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main: wt, worktrees }));
            const checkoutCalls = join(dir, "checkouts.txt");
            const installCalls = join(dir, "installs.txt");
            const preload = join(dir, "preload.ts");
            fs.writeFileSync(
                preload,
                [
                    "import {appendFileSync} from 'node:fs';const spawn=Bun.spawnSync;",
                    "Bun.spawnSync=(args,opts)=>{",
                    "if(args[0] === 'git' && (args.includes('fetch') || args.includes('--git-common-dir'))) return {exitCode:0,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)};",
                    "if(args[0] === 'git') {if(args.includes('checkout')) appendFileSync(" +
                        SafeJSON.stringify(checkoutCalls) +
                        ",'checkout\\n');return spawn(args,opts);}",
                    "if(args[0] === 'bun' && args[1] === 'install') {appendFileSync(" +
                        SafeJSON.stringify(installCalls) +
                        ",'intercepted, not installed\\n');process.exit(0);}",
                    "throw new Error('unexpected command');};",
                ].join("\n")
            );
            const result = Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "setup-wt.ts"),
                    "--run",
                    dir,
                    "--pr",
                    "1",
                    "--branch",
                    "pr-head",
                ],
                { stdout: "pipe", stderr: "pipe", env: env.getProcessEnv(), timeout: 5000 }
            );
            const refuse = mode === "unpublished" || mode === "unverifiable";
            expect(result.exitCode, result.stderr.toString()).toBe(refuse ? 1 : 0);
            expect(git("rev-parse", "HEAD")).toBe(refuse ? before : remote);
            expect(fs.existsSync(checkoutCalls)).toBe(!refuse);
            expect(fs.existsSync(installCalls)).toBe(!refuse);
            if (mode === "unpublished") {
                expect(result.stderr.toString()).toContain("unpublished");
            } else if (mode === "unverifiable") {
                expect(result.stderr.toString()).toContain("cannot verify");
            }
        }
    });
});

describe("round 19 review regressions", () => {
    test("integration uses the same dashboard lint and compiler preference as pre-push", () => {
        expect(PRE_PUSH_GUARDS).toContainEqual(["lint:dashboard", "bun", "run", "lint:dashboard"]);
        expect(PRE_PUSH_GUARDS).toContainEqual(["typecheck", "bun", "run", "typecheck", "--prefer-tsc-rs"]);
    });

    test("the prescribed judge pack includes the saved worker report", () => {
        const skill = fs.readFileSync(join(import.meta.dir, "../SKILL.md"), "utf8");
        const invocation = /`bun \.claude\/skills\/babysit\/scripts\/judge-pack\.ts ([^`]+)`/.exec(skill);
        expect(invocation).not.toBeNull();
        expect(invocation?.[1]).toContain("--report <worker-final file>");
    });
});

describe("round 21 review regressions", () => {
    test("Swift targets compile after local dependencies and reject invalid graphs", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-swift-order-"));
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main: dir }));
        for (const folder of ["Sources/App", "Sources/Support", "Tests/AppTests"]) {
            fs.mkdirSync(join(dir, folder), { recursive: true });
            fs.writeFileSync(join(dir, folder, "Fixture.swift"), "// compiler is mocked\n");
        }
        const original = Bun.spawnSync;
        const success = original([process.execPath, "-e", ""], { stdout: "pipe", stderr: "pipe" });
        const modules: string[] = [];
        let targets: unknown[] = [];
        const spawn = spyOn(Bun, "spawnSync").mockImplementation((args) => {
            const words = Array.from(args, String);
            if (words[1] === "package") {
                return { ...success, stdout: Buffer.from(SafeJSON.stringify({ targets })) };
            }
            if (words[0] === "xcrun" && words[1] === "swiftc") {
                modules.push(words[words.indexOf("-module-name") + 1]);
            }
            return { ...success, stdout: Buffer.from(dir) };
        });
        const argv = process.argv;
        process.argv = [
            process.execPath,
            "swift-typecheck.ts",
            "--package",
            dir,
            "--run",
            dir,
            "--out",
            join(dir, "out"),
            "--deps",
            dir,
        ];
        try {
            targets = [
                { name: "AppTests", type: "test", dependencies: [{ target: ["App", null] }] },
                {
                    name: "App",
                    type: "executable",
                    dependencies: [
                        { byName: ["Support", null] },
                        { byName: ["ExternalByName", null] },
                        { product: ["External", "external", null, null] },
                    ],
                },
                { name: "Support", type: "regular" },
            ];
            expect(typecheckPackage()).toBe(0);
            expect(modules).toEqual(["Support", "App", "AppTests"]);
            for (const [dependency, error] of [
                [{ target: ["Missing", null] }, "unknown local dependency"],
                [{ byName: ["App", null] }, "cycle"],
            ] as const) {
                modules.length = 0;
                targets = [{ name: "App", type: "regular", dependencies: [dependency] }];
                expect(() => typecheckPackage()).toThrow(error);
                expect(modules).toEqual([]);
            }
        } finally {
            process.argv = argv;
            spawn.mockRestore();
        }
    });
});

describe("swift typecheck reads the manifest as SwiftPM does", () => {
    test("a setting or a dependency under a condition that does not hold on a macOS debug build is left out", () => {
        const define = (name: string, condition?: unknown) => ({
            tool: "swift",
            kind: { define: { _0: name } },
            ...(condition ? { condition } : {}),
        });
        const [, app] = parseSwiftTargets(
            SafeJSON.stringify({
                traits: [
                    { name: "default", enabledTraits: ["On"] },
                    { name: "On", enabledTraits: [] },
                    { name: "Off", enabledTraits: [] },
                ],
                targets: [
                    {
                        name: "App",
                        type: "regular",
                        dependencies: [
                            { target: ["Mac", { platformNames: ["macos"] }] },
                            { target: ["Missing", { platformNames: ["linux"] }] },
                            { product: ["Gone", "other", null, { platformNames: ["linux"] }] },
                        ],
                        settings: [
                            define("ALWAYS"),
                            define("MAC", { platformNames: ["macos", "linux"] }),
                            define("DEBUGGING", { config: "debug" }),
                            define("TRAIT_ON", { traits: ["On"] }),
                            define("LINUX", { platformNames: ["linux"] }),
                            define("RELEASE", { config: "release" }),
                            define("TRAIT_OFF", { traits: ["Off"] }),
                        ],
                    },
                    { name: "Mac", type: "regular" },
                ],
            })
        );

        expect(app.defines).toEqual(["ALWAYS", "MAC", "DEBUGGING", "TRAIT_ON"]);
        expect(app.dependencies.map((dependency) => dependency.name)).toEqual(["Mac"]);
    });

    test("saved dumps evaluate no manifest, and by-name products, source spellings and module names resolve", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-swift-saved-"));
        const app = join(dir, "App");
        const kit = join(dir, "Kit");
        for (const file of [
            "App/Package.swift",
            "Kit/Package.swift",
            "App/Sources/C-Bridge/include/bridge.h",
            "App/Sources/Facade/Fixture.swift",
            "App/Sources/Facade/Generated/Skipped.swift",
            "Kit/Sources/Core/Fixture.swift",
            "Kit/Sources/Extra/Fixture.swift",
        ]) {
            fs.mkdirSync(dirname(join(dir, file)), { recursive: true });
            fs.writeFileSync(join(dir, file), "// mocked compiler fixture\n");
        }
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main: dir }));
        const appDump = join(dir, "app.json");
        const kitDump = join(dir, "kit.json");
        fs.writeFileSync(
            appDump,
            SafeJSON.stringify({
                dependencies: [{ fileSystem: [{ identity: "kit", path: kit }] }],
                targets: [
                    { name: "C-Bridge", type: "regular" },
                    {
                        name: "Facade",
                        type: "regular",
                        sources: ["."],
                        exclude: ["./Generated/"],
                        dependencies: [{ target: ["C-Bridge", null] }, { byName: ["Core", null] }],
                    },
                ],
            })
        );
        fs.writeFileSync(
            kitDump,
            SafeJSON.stringify({
                products: [{ name: "Core", targets: ["Core"] }],
                targets: [
                    {
                        name: "Core",
                        type: "regular",
                        sources: ["./Fixture.swift"],
                        dependencies: [{ product: ["Extra", "remote", null, null] }],
                    },
                    { name: "Extra", type: "regular" },
                ],
            })
        );
        const success = Bun.spawnSync([process.execPath, "-e", ""], {
            stdout: "pipe",
            stderr: "pipe",
            env: env.getProcessEnv(),
        });
        const commands: string[][] = [];
        const spawn = spyOn(Bun, "spawnSync").mockImplementation((command) => {
            const words = Array.from(command, String);
            commands.push(words);
            return { ...success, stdout: Buffer.from(dir) };
        });
        const argv = process.argv;
        const base = [process.execPath, "swift-typecheck.ts", "--package", app, "--run", dir];
        const rest = ["--out", join(dir, "out"), "--deps", dir, "--dump", `${app}=${appDump}`];
        const compiled = () => commands.filter((words) => words[1] === "swiftc");
        try {
            process.argv = [...base, ...rest, "--dump", `${kit}=${kitDump}`];
            expect(typecheckPackage()).toBe(0);
            expect(commands.filter((words) => words[1] === "package")).toEqual([]);
            expect(compiled().map((words) => words[words.indexOf("-module-name") + 1])).toEqual(["Core", "Facade"]);
            expect(compiled()[0]).toContain(join(kit, "Sources/Core/Fixture.swift"));
            expect(compiled()[1]).toContain(join(app, "Sources/Facade/Fixture.swift"));
            expect(compiled()[1].join(" ")).not.toContain("Skipped.swift");
            expect(fs.readFileSync(join(dir, "out/C_Bridge/module.modulemap"), "utf8")).toStartWith(
                "module C_Bridge {"
            );

            process.argv = [...base, ...rest];
            expect(() => typecheckPackage()).toThrow("SwiftPM must evaluate");

            const later = new Date(Date.now() + 60_000);
            fs.utimesSync(join(app, "Package.swift"), later, later);
            expect(() => typecheckPackage()).toThrow("is older than");
            expect(commands.filter((words) => words[1] === "package")).toEqual([]);
        } finally {
            process.argv = argv;
            spawn.mockRestore();
        }
    });
});

/** A preload line: GitHub shows the PR at `head` with green CI and nothing that blocks its merge. */
const greenGate = (head: string) => {
    const module = SafeJSON.stringify(join(import.meta.dir, "review-state.ts"));
    const state = SafeJSON.stringify({
        me: "alice",
        head,
        rollup: "SUCCESS",
        threads: [],
        reviews: [],
        comments: [],
        checks: [{ running: false, conclusion: "SUCCESS", title: "" }],
    });
    return `import {mock as gateMock} from 'bun:test';import * as gateState from ${module};const realState={...gateState};gateMock.module(${module},()=>({...realState,readPr:async()=>(${state}),readRecentReviewers:async()=>new Map()}));`;
};

describe("round 21 delivery and lifetime regressions", () => {
    test("landing bounds real GitHub children by the remaining wait budget", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-land-deadline-"));
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main: dir }));
        const preload = join(dir, "preload.ts");
        const evidence = join(dir, "reads.json");
        fs.writeFileSync(
            preload,
            [
                greenGate("fixture-head"),
                "import * as fs from 'node:fs';const spawn=Bun.spawnSync;let armed=false,clockReads=0,now=0;const reads=[];",
                "Date.now=()=>{if(armed){clockReads++;now=clockReads===1?0:Math.max(now,119900);}return now;};Bun.sleep=async(ms)=>{now+=ms;};process.on('exit',()=>fs.writeFileSync(" +
                    SafeJSON.stringify(evidence) +
                    ",JSON.stringify(reads)));",
                "const ok=(out='')=>({exitCode:0,stdout:Buffer.from(out),stderr:Buffer.alloc(0)});Bun.spawnSync=(args,opts)=>{if(args[0] === 'git'){if(args.includes('fetch') && opts.cwd === " +
                    SafeJSON.stringify(dir) +
                    ")armed=true;if(args.includes('rev-parse'))return ok('fixture-head');if(args.includes('log'))return ok('');return ok();}",
                'if(args[0] === \'gh\'){reads.push({timeout:opts.timeout});if(args.includes(\'headRefName,baseRefName,state\'))return ok(\'{"headRefName":"fixture","baseRefName":"main","state":"OPEN"}\');const result=spawn([process.execPath,\'-e\',\'await Bun.sleep(1000)\'],opts);reads.at(-1).signal=result.signalCode;now=Math.max(now,120000);return result;}return ok();};',
            ].join("\n")
        );
        const result = Bun.spawnSync(
            [
                process.execPath,
                "--preload",
                preload,
                join(import.meta.dir, "land.ts"),
                "--run",
                dir,
                "--wt",
                join(dir, "worker"),
                "--pr",
                "1",
                "--merge",
            ],
            { stdout: "pipe", stderr: "pipe", env: env.getProcessEnv(), timeout: 5000 }
        );
        expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(1);
        expect(result.stderr.toString()).toContain("after 120 s; not merging");
        const reads = SafeJSON.parse(fs.readFileSync(evidence, "utf8"), { strict: true }) as Array<{
            timeout: number;
            signal?: string;
        }>;
        expect(reads).toHaveLength(2);
        expect(reads[0].timeout).toBeGreaterThan(0);
        expect(reads[1]).toEqual({ timeout: 100, signal: "SIGKILL" });
    });

    test("reclaim refuses invalid plan timestamps before any scan or deletion", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-plan-time-"));
        const root = join(dir, "tmp");
        fs.mkdirSync(root);
        const scanned = join(dir, "scanned");
        const plan = join(dir, "plan.json");
        const preload = join(dir, "preload.ts");
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main: dir, prs: [] }));
        fs.writeFileSync(
            preload,
            [
                "import {mock} from 'bun:test';import * as fs from 'node:fs';import {SafeJSON} from " +
                    SafeJSON.stringify(join(import.meta.dir, "../../../../src/utils/json")) +
                    ";const parse=SafeJSON.parse.bind(SafeJSON);SafeJSON.parse=(...args)=>{const value=parse(...args);if(value?.createdAt === 'fixture-NaN')value.createdAt=NaN;return value;};const original={...fs};",
                "mock.module('node:fs',()=>({...original,realpathSync:(p)=>p === '/tmp'?" +
                    SafeJSON.stringify(root) +
                    ":original.realpathSync(p),renameSync:()=>{throw new Error('deletion reached');}}));",
                "mock.module(" +
                    SafeJSON.stringify(join(import.meta.dir, "../../../../src/utils/providers/session-paths.ts")) +
                    ",()=>({nativeSessionRoots:()=>[],nativeTranscriptMaxDepth:()=>4,nativeHomePath:()=>'/nonexistent-fixture-claude-home'}));Bun.spawnSync=()=>{original.writeFileSync(" +
                    SafeJSON.stringify(scanned) +
                    ",'scan');return {exitCode:0,stdout:Buffer.from('p1\\nn/unrelated-fixture\\n'),stderr:Buffer.alloc(0)};};",
                "const spawn=Bun.spawn;Bun.spawn=(args,opts)=>{if(args[0] !== '/usr/sbin/lsof') return spawn(args,opts);original.writeFileSync(" +
                    SafeJSON.stringify(scanned) +
                    ",'scan');return {stdout:'p1\\nn/unrelated-fixture\\n',stderr:'',exited:Promise.resolve(0),kill(){}};};",
            ].join("\n")
        );
        for (const createdAt of [
            undefined,
            String(Date.now()),
            "fixture-NaN",
            Date.now() + 86_400_000,
            Date.now() - 31 * 60_000,
        ]) {
            fs.writeFileSync(plan, SafeJSON.stringify({ createdAt, minAgeHours: 0, candidates: [] }));
            const result = Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "tmp-reclaim.ts"),
                    "--run",
                    dir,
                    "--apply",
                    "--plan",
                    plan,
                ],
                { stdout: "pipe", stderr: "pipe", env: { ...env.getProcessEnv(), TMPDIR: root }, timeout: 5000 }
            );
            expect(result.exitCode, String(createdAt) + result.stderr.toString()).toBe(2);
            expect(fs.existsSync(scanned)).toBe(false);
        }
        fs.writeFileSync(plan, SafeJSON.stringify({ createdAt: Date.now(), minAgeHours: 0, candidates: [] }));
        const valid = Bun.spawnSync(
            [
                process.execPath,
                "--preload",
                preload,
                join(import.meta.dir, "tmp-reclaim.ts"),
                "--run",
                dir,
                "--apply",
                "--plan",
                plan,
            ],
            { stdout: "pipe", stderr: "pipe", env: { ...env.getProcessEnv(), TMPDIR: root }, timeout: 5000 }
        );
        expect(valid.exitCode, valid.stderr.toString()).toBe(0);
        expect(fs.existsSync(scanned)).toBe(true);
    });

    test("steering uses the bounded shared executor and preserves failed-delivery evidence and exit codes", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-steer-executor-"));
        const file = join(dir, "prompt.md");
        fs.writeFileSync(file, "fixture prompt");
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main: dir }));
        const preload = join(dir, "preload.ts"),
            evidence = join(dir, "delivery.json");
        for (const code of [0, 7, 124]) {
            fs.writeFileSync(
                preload,
                [
                    "import {mock} from 'bun:test';import * as fs from 'node:fs';const record=(args,opts,via)=>fs.writeFileSync(" +
                        SafeJSON.stringify(evidence) +
                        ",JSON.stringify({args,cwd:opts.cwd,timeout:opts.timeout,via}));",
                    "mock.module(" +
                        SafeJSON.stringify(join(import.meta.dir, "../../../../src/ai/commands/agent/wait.ts")) +
                        ",()=>({readTurnBaseline:async()=>null}));",
                    "mock.module(" +
                        SafeJSON.stringify(join(import.meta.dir, "../../../../src/utils/cli/index.ts")) +
                        ",()=>({execTool:async(args,opts)=>{record(args,opts,'shared');return {success:" +
                        String(code === 0) +
                        ",exitCode:" +
                        code +
                        ",timedOut:" +
                        String(code === 124) +
                        ",stdout:'',stderr:'fixture delivery failure'};}}));",
                    "Bun.spawnSync=(args,opts)=>{if(args.includes('steer'))record(args,opts,'direct');return {exitCode:0,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)};};",
                ].join("\n")
            );
            const result = Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "steer.ts"),
                    "--run",
                    dir,
                    "--worker",
                    "fixture",
                    "--file",
                    file,
                ],
                { stdout: "pipe", stderr: "pipe", env: env.getProcessEnv(), timeout: 5000 }
            );
            expect(result.exitCode, result.stderr.toString()).toBe(code);
            const seen = SafeJSON.parse(fs.readFileSync(evidence, "utf8"), { strict: true }) as {
                args: string[];
                cwd: string;
                timeout: number;
                via: string;
            };
            expect(seen.via).toBe("shared");
            expect(seen.cwd).toBe(dir);
            expect(seen.timeout).toBeGreaterThan(0);
            expect(Number.isFinite(seen.timeout)).toBe(true);
            expect(seen.args).toEqual(["codex", "steer", "--name", "fixture", "--prompt-file", file]);
            const events = readEvents(dir);
            expect(events.at(code === 0 ? -1 : -2)?.text).toBe("fixture prompt");
            if (code !== 0) {
                expect(events.at(-1)?.text).toContain("steer NOT delivered");
            }
        }
    });
});

describe("round 22 judge pack paths", () => {
    test("committed accented and tab filenames retain their complete patches", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-pack-paths-"));
        const git = (...args: string[]) => {
            const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], {
                cwd: dir,
                stdout: "pipe",
                stderr: "pipe",
                env: env.getProcessEnv(),
            });
            expect(result.exitCode, result.stderr.toString()).toBe(0);
            return result.stdout.toString().trim();
        };
        git("init", "-q");
        git("config", "user.name", "Fixture");
        git("config", "user.email", "fixture@example.com");
        git("config", "core.quotePath", "true");
        const names = ["café.ts", "with\ttab.ts", "plain.test.ts"];
        for (const [i, name] of names.entries()) {
            fs.writeFileSync(join(dir, name), `export const marker${i} = "before";\n`);
        }
        git("add", "--", ...names);
        git("commit", "-qm", "fixture before");
        for (const [i, name] of names.entries()) {
            fs.writeFileSync(join(dir, name), `export const marker${i} = "after";\n`);
        }
        git("add", "--", ...names);
        git("commit", "-qm", "fixture after");
        const result = Bun.spawnSync(
            [process.execPath, join(import.meta.dir, "judge-pack.ts"), "--wt", dir, "--range", "HEAD~1..HEAD"],
            {
                stdout: "pipe",
                stderr: "pipe",
                env: env.getProcessEnv(),
                timeout: 5000,
            }
        );
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        const pack = result.stdout.toString();
        for (const i of names.keys()) {
            expect(pack, names[i]).toContain(`-export const marker${i} = "before";`);
            expect(pack, names[i]).toContain(`+export const marker${i} = "after";`);
        }
        expect(pack.indexOf('+export const marker2 = "after";')).toBeLessThan(
            pack.indexOf('+export const marker0 = "after";')
        );
    });
});

describe("round 22 external Swift products", () => {
    test("targets come from the dumped manifest, so computed app parts, their paths and defines are checked", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-swift-dump-"));
        const app = join(dir, "App");
        const kit = join(dir, "Kit");
        for (const file of [
            "App/Sources/Parts/Editor/Fixture.swift",
            "App/Sources/App/Fixture.swift",
            "Kit/Sources/Core/Fixture.swift",
            "Kit/Sources/Unused/Fixture.swift",
        ]) {
            fs.mkdirSync(join(dir, file, ".."), { recursive: true });
            fs.writeFileSync(join(dir, file), "// mocked compiler fixture\n");
        }
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main: dir }));
        const dumps: Record<string, unknown> = {
            [app]: {
                dependencies: [{ fileSystem: [{ identity: "kit", path: kit }] }],
                targets: [
                    {
                        name: "App",
                        type: "executable",
                        path: "Sources/App",
                        dependencies: [{ target: ["Editor", null] }],
                        settings: [{ tool: "swift", kind: { define: { _0: "PART_EDITOR" } } }],
                    },
                    {
                        name: "Editor",
                        type: "regular",
                        path: "Sources/Parts/Editor",
                        dependencies: [{ product: ["Core", "Kit", null, null] }],
                    },
                ],
            },
            [kit]: {
                products: [{ name: "Core", targets: ["Core"] }],
                targets: [
                    { name: "Core", type: "regular" },
                    { name: "Unused", type: "regular" },
                ],
            },
        };
        const success = Bun.spawnSync([process.execPath, "-e", ""], {
            stdout: "pipe",
            stderr: "pipe",
            env: env.getProcessEnv(),
        });
        const commands: string[][] = [];
        const spawn = spyOn(Bun, "spawnSync").mockImplementation((command) => {
            const words = Array.from(command, String);
            if (words[1] === "package") {
                return { ...success, stdout: Buffer.from(SafeJSON.stringify(dumps[words.at(-1) ?? ""])) };
            }
            if (words[1] === "swiftc") {
                commands.push(words);
            }
            return { ...success, stdout: Buffer.from(dir) };
        });
        const argv = process.argv;
        process.argv = [
            process.execPath,
            "swift-typecheck.ts",
            "--package",
            app,
            "--run",
            dir,
            "--out",
            join(dir, "out"),
            "--deps",
            dir,
        ];
        try {
            expect(typecheckPackage()).toBe(0);
            expect(commands.map((words) => words[words.indexOf("-module-name") + 1])).toEqual([
                "Core",
                "Editor",
                "App",
            ]);
            expect(commands.map((words) => words[words.indexOf("-package-name") + 1])).toEqual(["kit", "app", "app"]);
            expect(commands[1]).toContain(join(app, "Sources/Parts/Editor/Fixture.swift"));
            expect(commands[2].join(" ")).toContain("-D PART_EDITOR");
        } finally {
            spawn.mockRestore();
            process.argv = argv;
        }
    });

    test("a package reached through a symlink still finds the built modules of the main checkout", () => {
        const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-swift-link-")));
        const repo = join(dir, "repo");
        const main = join(dir, "main");
        const modules = join(main, "Pkg/.build/out/Products/Debug");
        fs.mkdirSync(join(repo, "Pkg/Sources/Kit"), { recursive: true });
        fs.writeFileSync(join(repo, "Pkg/Sources/Kit/Fixture.swift"), "// mocked compiler fixture\n");
        fs.mkdirSync(modules, { recursive: true });
        fs.symlinkSync(repo, join(dir, "link"));
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main }));
        const success = Bun.spawnSync([process.execPath, "-e", ""], {
            stdout: "pipe",
            stderr: "pipe",
            env: env.getProcessEnv(),
        });
        const commands: string[][] = [];
        const spawn = spyOn(Bun, "spawnSync").mockImplementation((command) => {
            const words = Array.from(command, String);
            if (words[1] === "package") {
                const dump = SafeJSON.stringify({ targets: [{ name: "Kit", type: "regular" }] });
                return { ...success, stdout: Buffer.from(dump) };
            }
            if (words[1] === "swiftc") {
                commands.push(words);
            }
            return { ...success, stdout: Buffer.from(repo) };
        });
        const argv = process.argv;
        process.argv = [
            process.execPath,
            "swift-typecheck.ts",
            "--package",
            join(dir, "link/Pkg"),
            "--run",
            dir,
            "--out",
            join(dir, "out"),
        ];
        try {
            expect(typecheckPackage()).toBe(0);
            expect(commands[0]).toContain(modules);
        } finally {
            spawn.mockRestore();
            process.argv = argv;
        }
    });

    test("local targets are ordered by dependency, and Swift cycles and missing targets are refused", () => {
        const dump = (...targets: { name: string; type: string; dependencies?: unknown[] }[]) =>
            SafeJSON.stringify({ targets });
        const targets = parseSwiftTargets(
            dump(
                {
                    name: "App",
                    type: "executable",
                    dependencies: [{ product: ["External", "Other", null, null] }, { byName: ["Support", null] }],
                },
                { name: "Support", type: "regular" }
            )
        );
        expect(targets.map((target) => target.name)).toEqual(["Support", "App"]);
        expect(() =>
            parseSwiftTargets(
                dump(
                    { name: "A", type: "regular", dependencies: [{ byName: ["B", null] }] },
                    { name: "B", type: "regular", dependencies: [{ byName: ["A", null] }] }
                )
            )
        ).toThrow("cycle");
        expect(() =>
            parseSwiftTargets(dump({ name: "A", type: "regular", dependencies: [{ target: ["Missing", null] }] }))
        ).toThrow("unknown local dependency");
    });
});

describe("round 23 landing squash hooks", () => {
    test.each(["normal", "stall", "reject"])("squash commit respects config hooks: %s", (mode) => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-land-hooks-"));
        const git = (...args: string[]) => {
            const p = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], {
                cwd: dir,
                stdout: "pipe",
                stderr: "pipe",
                env: env.getProcessEnv(),
            });
            expect(p.exitCode, p.stderr.toString()).toBe(0);
            return p.stdout.toString().trim();
        };
        git("init", "-q");
        git("config", "user.name", "Fixture");
        git("config", "user.email", "fixture@example.com");
        const file = join(dir, "fixture.txt");
        const commit = (text: string, subject: string) => {
            fs.writeFileSync(file, text);
            git("add", "--", "fixture.txt");
            git("commit", "-qm", subject);
            return git("rev-parse", "HEAD");
        };
        const base = commit("base", "base");
        const feature = commit("feature", "feat(tools): fixture feature");
        commit("round one", "fix(tools): #1 followup - first");
        const oldHead = commit("round two", "fix(tools): #1 followup - second");
        const tree = git("rev-parse", "HEAD^{tree}");
        git("update-ref", "refs/remotes/origin/main", base);
        git("update-ref", "refs/remotes/origin/fixture", oldHead);
        git("config", "hook.fixture-pre.event", "pre-commit");
        git(
            "config",
            "hook.fixture-pre.command",
            "printf 'pre-commit\\n' >> hook-marker" + (mode === "reject" ? "; exit 23" : "")
        );
        git("config", "hook.fixture-message.event", "commit-msg");
        git("config", "hook.fixture-message.command", "printf 'commit-msg\\n' >> hook-marker");
        expect(git("hook", "list", "pre-commit")).toContain("fixture-pre");
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "genesiscz/GenesisTools", main: dir }));
        const preload = join(dir, "preload.ts");
        const versions = join(import.meta.dir, "versions.ts");
        fs.writeFileSync(
            preload,
            [
                "import {mock} from 'bun:test';import * as versions from " +
                    SafeJSON.stringify(versions) +
                    ";const original={...versions};mock.module(" +
                    SafeJSON.stringify(versions) +
                    ",()=>({...original,newExecutablesStall:async()=>" +
                    String(mode === "stall") +
                    "}));",
                "const spawn=Bun.spawnSync;const ok=(out='')=>({exitCode:0,stdout:Buffer.from(out),stderr:Buffer.alloc(0)});Bun.spawnSync=(args,opts)=>{if(args[0] === 'gh'){if(args[1] !== 'pr' || args[2] !== 'view')throw new Error('no GitHub writes');return ok('{\"headRefName\":\"fixture\",\"baseRefName\":\"main\",\"state\":\"OPEN\"}');}if(args[0] === 'git'){if(args.includes('fetch'))return ok();if(args.includes('push'))throw new Error('no pushes');return spawn(args,opts);}if(args[0] === 'bun' && args[1] === 'scripts/git/check-commits.ts')return ok();throw new Error('unexpected command');};",
            ].join("\n")
        );
        const result = Bun.spawnSync(
            [
                process.execPath,
                "--preload",
                preload,
                join(import.meta.dir, "land.ts"),
                "--run",
                dir,
                "--wt",
                dir,
                "--pr",
                "1",
            ],
            {
                stdout: "pipe",
                stderr: "pipe",
                env: env.getProcessEnv(),
                timeout: 5000,
            }
        );
        expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(mode === "reject" ? 1 : 0);
        const marker = join(dir, "hook-marker");
        if (mode === "stall") {
            expect(fs.existsSync(marker)).toBe(false);
            expect(result.stdout.toString()).toContain("squash commit hooks disabled: new executables stall");
        } else {
            expect(fs.readFileSync(marker, "utf8")).toBe(
                mode === "reject" ? "pre-commit\n" : "pre-commit\ncommit-msg\n"
            );
        }
        expect(git("rev-parse", "HEAD")).not.toBe(oldHead);
        expect(git("rev-parse", "HEAD^{tree}")).toBe(mode === "reject" ? git("rev-parse", feature + "^{tree}") : tree);
        expect(git("log", "-1", "--format=%s")).toBe(
            mode === "reject"
                ? "feat(tools): fixture feature"
                : "fix(tools): #1 followup - address PR review (2 commits)"
        );
    });
});

describe("round 24 verification boundaries", () => {
    test("unsupported Swift target lists fail and whitespace declarations still compile", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-empty-targets-"));
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main: dir }));
        fs.mkdirSync(join(dir, "Sources/Kit"), { recursive: true });
        fs.writeFileSync(join(dir, "Sources/Kit/Fixture.swift"), "// mocked compiler fixture\n");
        const success = Bun.spawnSync([process.execPath, "-e", ""], {
            stdout: "pipe",
            stderr: "pipe",
            env: env.getProcessEnv(),
        });
        const commands: string[][] = [];
        let dump = "";
        const spawn = spyOn(Bun, "spawnSync").mockImplementation((args) => {
            const words = Array.from(args, String);
            if (words[1] === "package") {
                return { ...success, stdout: Buffer.from(dump) };
            }
            commands.push(words);
            return { ...success, stdout: Buffer.from(dir) };
        });
        const errors: string[] = [];
        const error = spyOn(console, "error").mockImplementation((text) => {
            errors.push(String(text));
        });
        const argv = process.argv;
        process.argv = [
            process.execPath,
            "swift-typecheck.ts",
            "--package",
            dir,
            "--run",
            dir,
            "--out",
            join(dir, "out"),
            "--deps",
            dir,
        ];
        try {
            for (const targets of [[], [{ name: "Tool", type: "plugin" }]]) {
                dump = SafeJSON.stringify({ targets });
                expect(typecheckPackage()).toBe(1);
                expect(errors.at(-1)).toContain("no supported targets");
                expect(commands).toEqual([]);
            }
            dump = SafeJSON.stringify({ targets: [{ name: "Kit", type: "regular" }] });
            expect(typecheckPackage()).toBe(0);
            expect(commands.filter((args) => args.includes("swiftc"))).toHaveLength(1);
        } finally {
            process.argv = argv;
            spawn.mockRestore();
            error.mockRestore();
        }
    });

    test("landing polls and merges the run-card repository for both merge methods", () => {
        for (const method of ["--rebase", "--squash"]) {
            const dir = fs.mkdtempSync(join(tmpdir(), "babysit-land-repo-"));
            fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/selected", main: dir }));
            const preload = join(dir, "preload.ts"),
                evidence = join(dir, "calls.json");
            fs.writeFileSync(
                preload,
                [
                    greenGate("fixture-head"),
                    "import {mock} from 'bun:test';import * as fs from 'node:fs';const views=[];let merge;process.on('exit',()=>fs.writeFileSync(" +
                        SafeJSON.stringify(evidence) +
                        ",JSON.stringify({views,merge})));",
                    "mock.module(" +
                        SafeJSON.stringify(join(import.meta.dir, "../../../../src/utils/cli/index.ts")) +
                        ",()=>({execTool:async(args)=>{merge=args;return {success:true,exitCode:0,stdout:'sha: '+ 'a'.repeat(40),stderr:''};}}));",
                    "const ok=(out='')=>({exitCode:0,stdout:Buffer.from(out),stderr:Buffer.alloc(0)});Bun.spawnSync=(args)=>{if(args[0] === 'gh'){views.push(args);return ok(args.includes('headRefOid')?'fixture-head':'{\"headRefName\":\"fixture\",\"baseRefName\":\"main\",\"state\":\"OPEN\"}');}if(args[0] === 'git'){if(args.includes('push'))throw new Error('no pushes');return ok(args.includes('rev-parse')?'fixture-head':'');}if(args[0] === 'bun' && args[1] === 'scripts/git/check-commits.ts')return ok();throw new Error('unexpected command');};",
                ].join("\n")
            );
            const result = Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "land.ts"),
                    "--run",
                    dir,
                    "--wt",
                    dir,
                    "--pr",
                    "1",
                    "--merge",
                    ...(method === "--squash" ? ["--squash"] : []),
                ],
                { stdout: "pipe", stderr: "pipe", env: env.getProcessEnv(), timeout: 5000 }
            );
            expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
            const calls = SafeJSON.parse(fs.readFileSync(evidence, "utf8"), { strict: true }) as {
                views: string[][];
                merge: string[];
            };
            expect(calls.views).toHaveLength(2);
            for (const args of calls.views) {
                expect(args[args.indexOf("--repo") + 1]).toBe("fixture/selected");
            }
            expect(calls.merge).toEqual(["github", "merge", method, "1", "--repo", "fixture/selected"]);
        }
    });
});

describe("round 25 review input and execution bounds", () => {
    test("a run deadline kills and reaps the real child before a second waiter acquires the slot", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-slot-runtime-"));
        const preload = join(dir, "preload.ts"),
            evidence = join(dir, "child.json");
        fs.writeFileSync(
            preload,
            [
                "import {mock} from 'bun:test';import * as fs from 'node:fs';mock.module(" +
                    SafeJSON.stringify(join(import.meta.dir, "../../../../src/utils/process/processes.ts")) +
                    ",()=>({listProcesses:()=>[]}));const spawn=Bun.spawn;",
                "Bun.spawn=(...args)=>{const child=spawn(...args);fs.writeFileSync(" +
                    SafeJSON.stringify(evidence) +
                    ",JSON.stringify({pid:child.pid}));child.exited.then(()=>fs.writeFileSync(" +
                    SafeJSON.stringify(evidence) +
                    ",JSON.stringify({pid:child.pid,signal:child.signalCode})));return child;};",
            ].join("\n")
        );
        const run = (minutes: string, code: string) =>
            Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "swift-slot.ts"),
                    "--wait-minutes",
                    "1",
                    "--run-minutes",
                    minutes,
                    "--",
                    process.execPath,
                    "-e",
                    code,
                ],
                { stdout: "pipe", stderr: "pipe", env: { ...env.getProcessEnv(), TMPDIR: dir }, timeout: 4000 }
            );
        const first = run("0.005", "await Bun.sleep(1500)");
        expect(first.exitCode, first.stderr.toString()).toBe(124);
        expect(first.stderr.toString()).toContain("run deadline");
        const child = SafeJSON.parse(fs.readFileSync(evidence, "utf8"), { strict: true }) as {
            pid: number;
            signal: string;
        };
        expect(child.signal).toBe("SIGKILL");
        expect(isProcessAlive(child.pid)).toBe(false);
        const second = run("1", "console.log('second waiter acquired')");
        expect(second.exitCode, second.stderr.toString()).toBe(0);
        expect(second.stdout.toString()).toContain("second waiter acquired");
        const acquired = trySwiftSlot(join(dir, "genesis-swift-slot.lock"));
        expect(acquired).not.toBeNull();
        acquired?.();
    }, 10000);
});

describe("round 26 posting and answering-turn fences", () => {
    test("a steer fence excludes the previous finished turn and accepts a reply finished before waiting", () => {
        for (const mode of ["previous", "fast"]) {
            const dir = fs.mkdtempSync(join(tmpdir(), "babysit-answer-fence-"));
            fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main: dir }));
            const prompt = join(dir, "prompt.md");
            fs.writeFileSync(prompt, "new round");
            const preload = join(dir, "preload.ts");
            fs.writeFileSync(
                preload,
                [
                    "import {mock} from 'bun:test';import {turnAnswers} from " +
                        SafeJSON.stringify(join(import.meta.dir, "../../../../src/utils/ai/transcripts/turn-wait.ts")) +
                        ";Date.now=()=>1000;Bun.sleep=async()=>{};",
                    "mock.module(" +
                        SafeJSON.stringify(join(import.meta.dir, "../../../../src/ai/commands/agent/wait.ts")) +
                        ",()=>({readTurnBaseline:async()=>({sessionId:'fixture-thread',turnStartedAt:1000,transcriptBytes:100})}));",
                    "mock.module(" +
                        SafeJSON.stringify(join(import.meta.dir, "../../../../src/utils/cli/index.ts")) +
                        ",()=>({execTool:async()=>({success:true,exitCode:0,stdout:'',stderr:''})}));",
                    "Bun.spawnSync=(args)=>{if(args[0] === 'git')return {exitCode:0,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)};if(!args.includes('wait'))throw new Error('unexpected child');const number=(flag)=>args.includes(flag)?Number(args[args.indexOf(flag)+1]):undefined;const window={turnStartedAfter:number('--sent-at'),turnNewerThan:number('--baseline-turn-started-at'),openedFromByte:number('--baseline-transcript-bytes')};const fast=" +
                        String(mode === "fast") +
                        ";const answers=turnAnswers(fast?2000:1000,window,fast?200:0);return {exitCode:answers?0:124,stdout:Buffer.from(JSON.stringify({outcome:answers?'done':'timeout',lastText:answers?(fast?'new round reply':'previous finished reply'):''})),stderr:Buffer.alloc(0)};};",
                ].join("\n")
            );
            const steer = Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "steer.ts"),
                    "--run",
                    dir,
                    "--worker",
                    "fixture",
                    "--pr",
                    "1",
                    "--round",
                    "2",
                    "--file",
                    prompt,
                ],
                { stdout: "pipe", stderr: "pipe", env: env.getProcessEnv(), timeout: 5000 }
            );
            expect(steer.exitCode, steer.stderr.toString()).toBe(0);
            const sent = readEvents(dir).at(-1);
            expect(sent?.meta?.sentAt).toBe(1000);
            expect(sent?.meta?.baselineTurnStartedAt).toBe(1000);
            expect(sent?.meta?.baselineTranscriptBytes).toBe(100);
            const waited = Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "wait-turn.ts"),
                    "--run",
                    dir,
                    "--worker",
                    "fixture",
                    "--thread",
                    "fixture-thread",
                    "--pr",
                    "1",
                    "--round",
                    "2",
                    "--timeout",
                    "1",
                ],
                { stdout: "pipe", stderr: "pipe", env: env.getProcessEnv(), timeout: 5000 }
            );
            expect(waited.exitCode, waited.stderr.toString()).toBe(mode === "fast" ? 0 : 124);
            const reply = readEvents(dir).at(-1);
            expect(reply?.text).not.toContain("previous finished reply");
            if (mode === "fast") {
                expect(reply?.text).toBe("new round reply");
            }
        }
    });
});

test("live turn waits refuse an absent fence or a different baseline session before reading a reply", () => {
    for (const mode of ["absent", "mismatch"]) {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-wait-missing-fence-"));
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/repo", main: dir }));
        if (mode === "mismatch") {
            appendEvent(dir, { kind: "steer", worker: "fixture", meta: { sentAt: 1000, sessionId: "another-thread" } });
        }
        const preload = join(dir, "preload.ts");
        fs.writeFileSync(
            preload,
            "Bun.spawnSync=(args)=>{if(args.includes('wait'))throw new Error('must not read an unfenced reply');return {exitCode:0,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)};};"
        );
        const result = Bun.spawnSync(
            [
                process.execPath,
                "--preload",
                preload,
                join(import.meta.dir, "wait-turn.ts"),
                "--run",
                dir,
                "--worker",
                "fixture",
                "--thread",
                "fixture-thread",
            ],
            { stdout: "pipe", stderr: "pipe", env: env.getProcessEnv(), timeout: 5000 }
        );
        expect(result.exitCode).toBe(2);
        expect(result.stderr.toString()).toContain(mode === "absent" ? "no answering-turn fence" : "--thread differs");
        expect(readEvents(dir).some((event) => event.kind === "turn")).toBe(false);
    }
});

describe("round 31 exclusive reclaim quarantines", () => {
    test.each(["directory", "symlink"])("preserves a pre-existing %s at the old quarantine name", (mode) => {
        const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-private-quarantine-")));
        const roots = [join(dir, "tmp"), join(dir, "user-tmp")];
        const outside = join(dir, "outside");
        for (const folder of [...roots, outside]) {
            fs.mkdirSync(folder);
        }
        fs.writeFileSync(join(outside, "keep.txt"), "external contents");
        const candidates = [
            join(roots[0], "fixture-first"),
            join(roots[0], "fixture-second"),
            join(roots[1], "fixture-third"),
        ];
        for (const file of candidates) {
            fs.writeFileSync(file, "planned contents");
        }
        const plan = join(dir, "plan.json");
        fs.writeFileSync(
            plan,
            SafeJSON.stringify({
                createdAt: Date.now(),
                minAgeHours: 0,
                candidates: candidates.map((path) => ({ path, ino: fs.lstatSync(path).ino, bytes: 0, newest: 0 })),
            })
        );
        const evidence = join(dir, "evidence.json");
        const preload = join(dir, "preload.ts");
        fs.writeFileSync(
            preload,
            [
                "import {mock} from 'bun:test';import * as fs from 'node:fs';import {join,dirname} from 'node:path';const original={...fs};",
                "const roots=" +
                    SafeJSON.stringify(roots) +
                    ", outside=" +
                    SafeJSON.stringify(outside) +
                    ", mode=" +
                    SafeJSON.stringify(mode) +
                    ";",
                "const old=roots.map(root=>{const path=join(root,'.tmp-reclaim-'+process.pid);if(mode==='symlink')original.symlinkSync(outside,path);else {original.mkdirSync(path);original.writeFileSync(join(path,'keep.txt'),'pre-existing contents');}return {path,ino:original.lstatSync(path).ino};});",
                "const created=[],moves=[],cleanups=[];const save=()=>original.writeFileSync(" +
                    SafeJSON.stringify(evidence) +
                    ",JSON.stringify({old,created,moves,cleanups}));save();",
                "mock.module('node:fs',()=>({...original,realpathSync:p=>p==='/tmp'?roots[0]:original.realpathSync(p),mkdtempSync:prefix=>{const path=original.mkdtempSync(prefix);created.push({path,mode:original.lstatSync(path).mode&511});save();return path;},renameSync:(from,to)=>{moves.push({from,to,mode:original.lstatSync(dirname(to)).mode&511});save();return original.renameSync(from,to);},rmSync:(path,opts)=>{cleanups.push(path);save();return original.rmSync(path,opts);}}));",
                "mock.module(" +
                    SafeJSON.stringify(join(import.meta.dir, "../../../../src/utils/providers/session-paths.ts")) +
                    ",()=>({nativeSessionRoots:()=>[],nativeTranscriptMaxDepth:()=>4,nativeHomePath:()=>'/nonexistent-fixture-claude-home'}));",
                "Bun.spawnSync=()=>{throw new Error('unexpected command');};",
                "const spawn=Bun.spawn;Bun.spawn=(args,opts)=>args[0]!=='/usr/sbin/lsof'?spawn(args,opts):{stdout:'p1\\nn/unrelated-fixture\\n',stderr:'',exited:Promise.resolve(0),kill(){}};",
            ].join("\n")
        );
        try {
            const result = Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "tmp-reclaim.ts"),
                    "--apply",
                    "--plan",
                    plan,
                ],
                {
                    stdout: "pipe",
                    stderr: "pipe",
                    env: { ...env.getProcessEnv(), TMPDIR: roots[1] },
                    timeout: 5000,
                }
            );
            expect(result.exitCode, result.stderr.toString()).toBe(0);
            const seen = SafeJSON.parse(fs.readFileSync(evidence, "utf8"), { strict: true }) as {
                old: Array<{ path: string; ino: number }>;
                created: Array<{ path: string; mode: number }>;
                moves: Array<{ from: string; to: string; mode: number }>;
                cleanups: string[];
            };
            for (const old of seen.old) {
                expect(fs.existsSync(old.path), "pre-existing quarantine must survive").toBe(true);
                expect(fs.lstatSync(old.path).ino).toBe(old.ino);
                expect(fs.lstatSync(old.path).isSymbolicLink()).toBe(mode === "symlink");
                expect(fs.readFileSync(join(old.path, "keep.txt"), "utf8")).toBe(
                    mode === "symlink" ? "external contents" : "pre-existing contents"
                );
            }
            expect(fs.readdirSync(outside)).toEqual(["keep.txt"]);
            expect(seen.created).toHaveLength(2);
            expect(seen.created.map((folder) => dirname(folder.path)).sort()).toEqual([...roots].sort());
            expect(seen.created.every((folder) => folder.mode === 0o700)).toBe(true);
            expect(seen.moves.map((move) => move.from)).toEqual(candidates);
            for (const move of seen.moves) {
                expect(seen.created.map((folder) => folder.path)).toContain(dirname(move.to));
                expect(dirname(dirname(move.to))).toBe(dirname(move.from));
                expect(move.mode).toBe(0o700);
                expect(fs.existsSync(move.from)).toBe(false);
                expect(fs.existsSync(move.to)).toBe(false);
            }
            expect(seen.cleanups.sort()).toEqual(seen.created.map((folder) => folder.path).sort());
            expect(seen.created.every((folder) => !fs.existsSync(folder.path))).toBe(true);
            expect(result.stdout.toString()).toContain("removed 3 of 3 planned entries");
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("round 32 dedicated review regressions", () => {
    test.each(["new", "noprefix", "colon", "ambiguous", "unicode", "old", "old-colon"])(
        "personal-data probe associates real filenames: %s",
        async (mode) => {
            const dir = fs.mkdtempSync(join(tmpdir(), "babysit-probe-paths-"));
            const repo = join(dir, "repo");
            fs.mkdirSync(repo);
            const markers = join(dir, "markers.txt"),
                config = join(dir, "gitconfig");
            fs.writeFileSync(markers, "fixture\tINVENTED_PRIVACY_NEEDLE\n");
            fs.writeFileSync(config, mode === "noprefix" ? "[diff]\n noprefix = true\n" : "");
            await env.testing.withOverrides(
                { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1", PLACEHOLDER_MARKERS_FILE: markers },
                async () => {
                    const git = (args: string[], stdin?: string) => {
                        const p = Bun.spawnSync(["git", ...args], {
                            cwd: repo,
                            env: env.getProcessEnv(),
                            stdout: "pipe",
                            stderr: "pipe",
                            ...(stdin !== undefined ? { stdin: Buffer.from(stdin) } : {}),
                        });
                        expect(p.exitCode, p.stderr.toString()).toBe(0);
                        return p.stdout.toString().trim();
                    };
                    git(["init", "-q"]);
                    const file = ["colon", "ambiguous", "old-colon"].includes(mode)
                        ? "fixture:1:secret.txt"
                        : mode === "unicode"
                          ? "café.txt"
                          : "fixture.txt";
                    fs.writeFileSync(join(repo, file), "ordinary\nINVENTED_PRIVACY_NEEDLE\n");
                    git(["add", "--", file]);
                    const from = mode.startsWith("old")
                        ? git(["write-tree"])
                        : git(["hash-object", "-w", "-t", "tree", "--stdin"], "");
                    if (mode.startsWith("old")) {
                        fs.appendFileSync(join(repo, file), "new ordinary line\n");
                    }
                    if (mode === "ambiguous") {
                        fs.writeFileSync(join(repo, "fixture"), "ordinary\n");
                    }
                    git(["add", "--all"]);
                    const to = git(["write-tree"]);
                    expect(probeAddedLines({ wt: repo, from, to })).toBe(mode.startsWith("old"));
                }
            );
            fs.rmSync(dir, { recursive: true, force: true });
        }
    );

    test.each(["free", "lock", "external", "acquired-late"])(
        "Swift queue deadline fences %s before spawning",
        async (mode) => {
            const dir = fs.mkdtempSync(join(tmpdir(), "babysit-slot-queue-"));
            const preload = join(dir, "preload.ts");
            fs.writeFileSync(
                preload,
                "import {mock} from 'bun:test';const start=Date.now();mock.module(" +
                    SafeJSON.stringify(join(import.meta.dir, "../../../../src/utils/process/processes.ts")) +
                    ",()=>({listProcesses:()=> " +
                    String(mode === "external") +
                    " && Date.now()-start<400 ? [{name:'swift-test'}] : []}));" +
                    (mode === "acquired-late"
                        ? "const fs=await import('node:fs');const original={...fs};Date.now=()=>1000;mock.module('node:fs',()=>({...original,openSync:(...args)=>{const fd=original.openSync(...args);Date.now=()=>2000;return fd;}}));"
                        : "")
            );
            let release = mode === "lock" ? trySwiftSlot(join(dir, "genesis-swift-slot.lock")) : null;
            const timer = setTimeout(() => {
                release?.();
                release = null;
            }, 400);
            const started = Date.now();
            const child = Bun.spawn(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "swift-slot.ts"),
                    "--wait-minutes",
                    mode === "free" ? "1" : "0.0025",
                    "--",
                    process.execPath,
                    "-e",
                    "console.log('CHILD_STARTED')",
                ],
                {
                    env: { ...env.getProcessEnv(), TMPDIR: dir },
                    stdout: "pipe",
                    stderr: "pipe",
                    timeout: 1500,
                }
            );
            try {
                const code = await child.exited;
                const out = await new Response(child.stdout).text();
                expect(code).toBe(mode === "free" ? 0 : 124);
                expect(out.includes("CHILD_STARTED")).toBe(mode === "free");
                expect(Date.now() - started).toBeLessThan(1000);
            } finally {
                clearTimeout(timer);
                release?.();
                if (child.exitCode === null) {
                    child.kill("SIGKILL");
                }
                await child.exited;
            }
            const next = trySwiftSlot(join(dir, "genesis-swift-slot.lock"));
            expect(next).not.toBeNull();
            next?.();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    );
});

describe("round 32 policy and landing routing", () => {
    test("late security and dedicated reviews are always fixed, with one shared policy", async () => {
        const { roundPolicy, shouldFixFinding } = await import("./policy");
        const late = roundPolicy({ round: 32, changedFiles: 63 });
        expect(shouldFixFinding(late, "Low", true)).toBe(true);
        expect(shouldFixFinding(late, "High")).toBe(true);
        expect(shouldFixFinding(late, "major")).toBe(true);
        expect(shouldFixFinding(late, "Medium")).toBe(false);
        expect(shouldFixFinding(roundPolicy({ round: 32, changedFiles: 120, dedicatedReview: true }), "Low")).toBe(
            true
        );

        // Critical, Major and High are one level under three names, in every rule that reads a severity.
        for (const label of ["Critical", "Major", "High"]) {
            const header = `_⚠️ Potential issue_ | _🟠 ${label}_`;
            expect([label, declaredReviewClass(header)?.severity]).toEqual([label, "high"]);
            expect([label, blockingLabel(header)]).toEqual([label, "high"]);
            expect([label, blockingLabel(`**${label}:** the lock is never freed`)]).toEqual([
                label,
                label.toLowerCase(),
            ]);
            expect([label, shouldFixFinding(late, label)]).toEqual([label, true]);
            expect([label, REPLY_SEVERITIES.some((entry) => entry === label.toLowerCase())]).toEqual([label, true]);
        }

        expect(roundPolicy({ round: 3, changedFiles: 100 }).fixAll).toBe(false);
        // One rule for every size since 2026-10-18: a PR over 100 files no longer gets a third fix-everything round.
        expect(roundPolicy({ round: 3, changedFiles: 101 }).fixAll).toBe(false);
        expect(roundPolicy({ round: 2, changedFiles: 101 }).fixAll).toBe(true);
        for (const template of ["brief-self-fetch.md", "brief-template.md"]) {
            const text = fs.readFileSync(join(import.meta.dir, "../references", template), "utf8");
            expect(text).toContain("{{ROUND_POLICY}}");
            expect(text).not.toContain("never defer");
        }
        const skill = fs.readFileSync(join(import.meta.dir, "../SKILL.md"), "utf8");
        expect(skill).not.toContain("the reviewer bot reviewed\nthe CURRENT head");
        expect(fs.readFileSync(join(import.meta.dir, "../references/landing.md"), "utf8")).toContain(
            "Merge without waiting for the review of the last judged fix"
        );
        expect(skill.replace(/\s+/g, " ")).toContain("Judge against the same derived round policy");
    });

    test.each(["prepare", "merge", "probe-blocks", "verify-fails"])(
        "other-repository landing uses run-card gates: %s",
        (mode) => {
            const dir = fs.mkdtempSync(join(tmpdir(), "babysit-other-land-"));
            const old = "a".repeat(40),
                head = mode === "prepare" ? old : "b".repeat(40);
            fs.writeFileSync(
                join(dir, "run.json"),
                SafeJSON.stringify({
                    repo: "fixture/other",
                    main: dir,
                    verify: [["sh", "-c", mode === "verify-fails" ? "exit 7" : "printf fixture-pass"]],
                })
            );
            const preload = join(dir, "preload.ts"),
                evidence = join(dir, "evidence.json");
            fs.writeFileSync(
                preload,
                [
                    greenGate(old),
                    "import {mock} from 'bun:test';import * as fs from 'node:fs';import * as versions from " +
                        SafeJSON.stringify(join(import.meta.dir, "versions.ts")) +
                        ";const original={...versions};const calls=[],probes=[],merges=[];process.on('exit',()=>fs.writeFileSync(" +
                        SafeJSON.stringify(evidence) +
                        ",JSON.stringify({calls,probes,merges})));",
                    "mock.module(" +
                        SafeJSON.stringify(join(import.meta.dir, "versions.ts")) +
                        ",()=>({...original,ensureConfigHooks:()=> 'fixture hooks'}));",
                    "mock.module(" +
                        SafeJSON.stringify(join(import.meta.dir, "probe.ts")) +
                        ",()=>({probeAddedLines:input=>{probes.push(input);return " +
                        String(mode !== "probe-blocks") +
                        ";}}));",
                    "mock.module(" +
                        SafeJSON.stringify(join(import.meta.dir, "../../../../src/utils/cli/index.ts")) +
                        ",()=>({execTool:async(args)=>{merges.push(args);return {success:true,stdout:'sha: '+ 'b'.repeat(40),stderr:'',exitCode:0};}}));",
                    "const spawn=Bun.spawnSync,ok=(out='')=>({exitCode:0,stdout:Buffer.from(out),stderr:Buffer.alloc(0)});Bun.spawnSync=(args,opts)=>{calls.push(args);if(args[0]==='sh')return spawn(args,opts);if(args[0]==='gh')return ok(args.includes('headRefOid')?" +
                        SafeJSON.stringify(head) +
                        ":JSON.stringify({headRefName:'fixture',baseRefName:'main',state:'OPEN'}));if(args[0]==='git'){if(args.includes('rev-parse'))return ok(args.at(-1)==='origin/fixture'?" +
                        SafeJSON.stringify(old) +
                        ":" +
                        SafeJSON.stringify(head) +
                        ");return ok();}throw new Error('GenesisTools-only gate reached: '+args.join(' '));};",
                ].join("\n")
            );
            const p = Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "land.ts"),
                    "--run",
                    dir,
                    "--wt",
                    dir,
                    "--pr",
                    "1",
                    ...(mode === "prepare" ? [] : ["--merge"]),
                ],
                { stdout: "pipe", stderr: "pipe", env: env.getProcessEnv(), timeout: 5000 }
            );
            expect(p.exitCode, p.stderr.toString()).toBe(["probe-blocks", "verify-fails"].includes(mode) ? 1 : 0);
            const seen = SafeJSON.parse(fs.readFileSync(evidence, "utf8"), { strict: true }) as {
                calls: string[][];
                probes: Array<{ wt: string; from: string; to: string }>;
                merges: string[][];
            };
            expect(
                seen.calls.some(
                    (args) =>
                        args.includes("scripts/git/check-commits.ts") ||
                        args.includes("scripts/ci/placeholder-check.sh")
                )
            ).toBe(false);
            expect(seen.calls.some((args) => args[0] === "sh")).toBe(true);
            expect(seen.probes).toEqual(
                ["prepare", "verify-fails"].includes(mode) ? [] : [{ wt: dir, from: old, to: head }]
            );
            const pushes = seen.calls.filter((args) => args.includes("push"));
            expect(pushes).toHaveLength(mode === "merge" ? 1 : 0);
            if (mode === "merge") {
                expect(pushes[0]).toContain("--force-with-lease=refs/heads/fixture:" + old);
                expect(pushes[0]).toContain(head + ":refs/heads/fixture");
                expect(seen.merges).toHaveLength(1);
            } else {
                expect(seen.merges).toEqual([]);
            }
        }
    );
});

describe("tmp-reclaim --own-session lists only the live session's build output", () => {
    const session = "1b4001ba-d479-40f2-9e25-b13cb2ef5a13";

    function plantSession(
        cc = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-own-"))),
        project = "Project"
    ): { cc: string; dir: string; nonBuild: string[] } {
        const dir = join(cc, project, session);
        const file = (path: string, text = "x") => {
            fs.mkdirSync(dirname(join(dir, path)), { recursive: true });
            fs.writeFileSync(join(dir, path), text);
        };
        // Build output: a scratch path of SwiftPM entries only, a `.build` whose checkouts are git clones (so only its
        // triple folder may go), and a module cache.
        file("pluggable/b-hub/arm64-apple-macosx/debug/App.o");
        file("pluggable/b-hub/workspace-state.json", "{}");
        file("pluggable/b-hub/build.db");
        file("pkg/.build/arm64-apple-macosx/debug/Kit.o");
        file("pkg/.build/workspace-state.json", "{}");
        file("pkg/.build/checkouts/dep/.git/HEAD", "ref: refs/heads/main\n");
        file("pluggable/mc/ABC/Foundation-1.pcm");
        file("pluggable/mc/Swift-2.swiftmodule");
        file("pluggable/mc/modules.timestamp");
        // Everything below must never be listed, nor any folder above it.
        const nonBuild = [
            "briefs/520-r1.md",
            "logs/run.log",
            "524-r2-replies.json",
            "fix.patch",
            "pluggable/b-notes/notes.md",
            "mc-mixed/readme.txt",
            "removals/old/arm64-apple-macosx/debug/Old.o",
            "worktrees/w/node_modules/dep/.build/arm64-apple-macosx/x.o",
        ];
        for (const path of nonBuild) {
            file(path);
        }
        file("pluggable/b-notes/arm64-apple-macosx/debug/Notes.o");
        file("pluggable/b-notes/workspace-state.json", "{}");
        file("mc-mixed/Foundation-1.pcm");
        fs.symlinkSync(join(dir, "pluggable/b-hub/arm64-apple-macosx"), join(dir, "linked-triple"));
        return { cc, dir, nonBuild: nonBuild.map((path) => join(dir, path)) };
    }

    test("the dry-run list holds build output and never a planted non-build file", () => {
        const { dir, nonBuild } = plantSession();
        const listed = ownBuildOutput(dir);
        expect(listed).toEqual(
            [
                "pkg/.build/arm64-apple-macosx",
                "pluggable/b-hub",
                "pluggable/b-notes/arm64-apple-macosx",
                "pluggable/mc",
            ].map((path) => join(dir, path))
        );
        for (const path of nonBuild) {
            expect(listed.filter((candidate) => path === candidate || path.startsWith(`${candidate}/`))).toEqual([]);
        }
        expect(buildOutputKind(join(dir, "pluggable/b-notes"))).toBeNull();
        expect(buildOutputKind(join(dir, "mc-mixed"))).toBeNull();
        expect(buildOutputKind(join(dir, "linked-triple"))).toBeNull();
        expect(buildOutputKind(join(dir, "pluggable/mc"))).toBe("module-cache");
    });

    test("a triple folder counts only when SwiftPM made it: in a scratch path, holding configuration folders only", () => {
        const { dir } = plantSession();
        const saved = join(dir, "saved/arm64-apple-macosx");
        fs.mkdirSync(join(saved, "debug"), { recursive: true });
        fs.writeFileSync(join(saved, "debug/Old.o"), "x");
        expect(buildOutputKind(saved)).toBeNull();
        expect(ownBuildOutput(dir)).not.toContain(saved);
        // A note dropped into a real triple folder, with its inode kept: it is no longer pure build output.
        const triple = join(dir, "pluggable/b-notes/arm64-apple-macosx");
        const before = fs.lstatSync(triple).ino;
        fs.writeFileSync(join(triple, "kept.md"), "a note");
        fs.writeFileSync(join(triple, "fix.patch"), "a patch");
        expect(fs.lstatSync(triple).ino).toBe(before);
        expect(buildOutputKind(triple)).toBeNull();
        expect(judgeOwn(triple, { sessionDirs: [dir], open: new OpenFiles([]), minAgeMinutes: 0 })).toBe(
            "not-build-output"
        );
    });

    test("judgeOwn keeps the guards: recent, open, FIFO, outside the session, not build output", () => {
        const { cc, dir } = plantSession();
        // A change time can sit a millisecond ahead of Date.now(); with a zero age limit that still reads as recent.
        Bun.sleepSync(20);
        const options = { sessionDirs: [dir], open: new OpenFiles([]), minAgeMinutes: 0 };
        const hub = join(dir, "pluggable/b-hub");
        const verdict = judgeOwn(hub, options);
        expect(typeof verdict === "string" ? verdict : verdict.path).toBe(hub);
        expect(judgeOwn(hub, { ...options, minAgeMinutes: 10 })).toBe("recent");
        expect(judgeOwn(hub, { ...options, open: new OpenFiles([join(hub, "build.db")]) })).toBe("open-file");
        const asideInHub = { dir: join(hub, "arm64-apple-macosx"), requestId: "asdown" };
        expect(judgeOwn(hub, { ...options, pending: [asideInHub] })).toBe("aside-pending");
        expect(judgeOwn(join(dir, "pluggable/b-notes"), options)).toBe("not-build-output");
        expect(judgeOwn(join(dir, "removals/old/arm64-apple-macosx"), options)).toBe("skipped-folder");
        expect(judgeOwn(join(dir, "linked-triple"), options)).toBe("symlink");
        const outside = join(cc, "Other", "arm64-apple-macosx");
        fs.mkdirSync(outside, { recursive: true });
        expect(judgeOwn(outside, options)).toBe("outside-session");
        expect(
            Bun.spawnSync(["mkfifo", join(hub, "arm64-apple-macosx/debug/pipe")], { env: process.env }).exitCode
        ).toBe(0);
        expect(judgeOwn(hub, options)).toBe("socket");
    });

    /** What a killed own-session apply leaves in the session folder: mkdtemp's private folder with a moved triple. */
    function plantQuarantine(path: string): string {
        fs.mkdirSync(join(path, "0-arm64-apple-macosx", "debug"), { recursive: true });
        fs.writeFileSync(join(path, "0-arm64-apple-macosx", "debug", "App.o"), "x");
        fs.chmodSync(path, 0o700);
        return path;
    }

    test("a quarantine a killed own-session apply left is listed whole, and taken once its pid is gone", () => {
        const { dir } = plantSession();
        const orphan = plantQuarantine(join(dir, ".tmp-reclaim-999999999-Ab12Cd"));
        const legacy = plantQuarantine(join(dir, ".tmp-reclaim-Ef34Gh"));
        const live = plantQuarantine(join(dir, `.tmp-reclaim-${process.pid}-Ij56Kl`));
        // Not mkdtemp's: readable by others, or not directly in the session folder.
        const shared = plantQuarantine(join(dir, ".tmp-reclaim-999999999-Mn78Op"));
        fs.chmodSync(shared, 0o755);
        const nested = plantQuarantine(join(dir, "pluggable", ".tmp-reclaim-999999999-Qr90St"));
        const listed = ownBuildOutput(dir);
        expect(listed.filter((path) => path.includes("/.tmp-reclaim-"))).toEqual([legacy, orphan, shared, live].sort());
        Bun.sleepSync(20);
        const options = { sessionDirs: [dir], open: new OpenFiles([]), minAgeMinutes: 0 };
        for (const taken of [orphan, legacy]) {
            const verdict = judgeOwn(taken, options);
            expect(typeof verdict === "string" ? verdict : verdict.path).toBe(taken);
        }
        expect(judgeOwn(live, options)).toBe("live-quarantine");
        expect(judgeOwn(shared, options)).toBe("not-build-output");
        expect(judgeOwn(nested, options)).toBe("not-build-output");
        expect(
            judgeOwn(orphan, { ...options, open: new OpenFiles([join(orphan, "0-arm64-apple-macosx/debug/App.o")]) })
        ).toBe("open-file");
    });

    test("the session is found by its full uuid only", () => {
        const { cc, dir } = plantSession();
        expect(ownSessionDirs(session, cc)).toEqual([dir]);
        expect(() => ownSessionDirs("1b4001ba", cc)).toThrow("full session uuid");
        // A plain file beside the project folders (a stray install log) is no project: lstat of `<file>/<id>` is ENOTDIR.
        fs.writeFileSync(join(cc, "stray-install.log"), "log");
        expect(ownSessionDirs(session, cc)).toEqual([dir]);
    });

    /** A session under `<test TMPDIR>/cc/<unique project>/`, the only place an own-session plan may name. */
    function plantInTmpCc(): ReturnType<typeof plantSession> {
        const cc = join(fs.realpathSync(tmpdir()), "cc");
        fs.mkdirSync(cc, { recursive: true });
        return plantSession(cc, basename(fs.mkdtempSync(join(cc, "Project-"))));
    }

    function reclaim(args: string[], extraEnv: Record<string, string> = {}) {
        return Bun.spawnSync([process.execPath, join(import.meta.dir, "tmp-reclaim.ts"), ...args], {
            stdout: "pipe",
            stderr: "pipe",
            env: { ...process.env, ...extraEnv },
        });
    }

    test("a missing or empty --own-session value is a usage error, never the regular dry run", () => {
        const run = fs.mkdtempSync(join(tmpdir(), "babysit-own-run-"));
        for (const args of [["--own-session"], ["--own-session", ""], ["--own-session", "   "]]) {
            const result = reclaim(args, { BABYSIT_RUN: run });
            expect(result.exitCode).toBe(2);
            expect(result.stderr.toString()).toContain("--own-session needs the full session uuid");
        }
        expect(fs.existsSync(join(run, "logs"))).toBe(false);
    });

    test("apply refuses an own-session plan outside <tmp>/cc/<project>/<uuid> or with a bad age, and moves nothing", () => {
        const { dir } = plantSession();
        const hub = join(dir, "pluggable/b-hub");
        const planned = [{ path: hub, ino: fs.lstatSync(hub).ino, bytes: 1, newest: 0 }];
        const inCc = plantInTmpCc();
        const inCcHub = join(inCc.dir, "pluggable/b-hub");
        const cases = [
            { candidates: planned, ownSession: { id: session, dirs: [dir], minAgeMinutes: 0 } },
            {
                candidates: [{ path: inCcHub, ino: fs.lstatSync(inCcHub).ino, bytes: 1, newest: 0 }],
                ownSession: { id: session, dirs: [inCc.dir], minAgeMinutes: -1 },
            },
        ];
        for (const [index, body] of cases.entries()) {
            const plan = join(dir, "..", `bad-plan-${index}.json`);
            fs.writeFileSync(plan, SafeJSON.stringify({ createdAt: Date.now(), minAgeHours: 0, ...body }));
            const result = reclaim(["--apply", "--plan", plan]);
            expect(result.exitCode).toBe(2);
            expect(result.stderr.toString()).toContain("the plan's ownSession needs");
        }
        expect(fs.existsSync(hub)).toBe(true);
        expect(fs.existsSync(inCcHub)).toBe(true);
    });

    test("apply removes the planned build output and refuses an entry that is no longer build output", () => {
        const { dir } = plantInTmpCc();
        const hub = join(dir, "pluggable/b-hub");
        const notesTriple = join(dir, "pluggable/b-notes/arm64-apple-macosx");
        const candidate = (path: string) => ({ path, ino: fs.lstatSync(path).ino, bytes: 1, newest: 0 });
        const planned = [candidate(hub), candidate(notesTriple)];
        // After the dry run someone put a note into the triple folder's place: the apply must refuse it.
        fs.rmSync(notesTriple, { recursive: true });
        fs.mkdirSync(notesTriple);
        fs.writeFileSync(join(notesTriple, "kept.md"), "a note");
        const plan = join(dir, "..", "plan.json");
        fs.writeFileSync(
            plan,
            SafeJSON.stringify({
                createdAt: Date.now(),
                minAgeHours: 0,
                candidates: planned,
                ownSession: { id: session, dirs: [dir], minAgeMinutes: 0 },
            })
        );
        const result = Bun.spawnSync(
            [process.execPath, join(import.meta.dir, "tmp-reclaim.ts"), "--apply", "--plan", plan],
            { stdout: "pipe", stderr: "pipe", env: process.env }
        );
        expect(result.stderr.toString()).toBe("");
        expect(result.stdout.toString()).toContain("removed 1 of 2 planned entries");
        expect(fs.existsSync(hub)).toBe(false);
        expect(fs.readFileSync(join(notesTriple, "kept.md"), "utf8")).toBe("a note");
        expect(fs.existsSync(join(dir, "pluggable/b-notes/notes.md"))).toBe(true);
    });

    test("after a killed own-session apply, the next own-session plan frees its quarantine", () => {
        const { dir } = plantInTmpCc();
        const orphan = plantQuarantine(join(dir, ".tmp-reclaim-999999999-Ab12Cd"));
        Bun.sleepSync(20);
        // The dry run's own steps: list, then judge each entry.
        const planned = ownBuildOutput(dir).flatMap((path) => {
            const verdict = judgeOwn(path, { sessionDirs: [dir], open: new OpenFiles([]), minAgeMinutes: 0 });
            return typeof verdict === "string" || verdict.path !== orphan ? [] : [verdict];
        });
        expect(planned.map((candidate) => candidate.path)).toEqual([orphan]);
        const plan = join(dir, "..", "quarantine-plan.json");
        fs.writeFileSync(
            plan,
            SafeJSON.stringify({
                createdAt: Date.now(),
                minAgeHours: 0,
                candidates: planned,
                ownSession: { id: session, dirs: [dir], minAgeMinutes: 0 },
            })
        );
        const result = Bun.spawnSync(
            [process.execPath, join(import.meta.dir, "tmp-reclaim.ts"), "--apply", "--plan", plan],
            { stdout: "pipe", stderr: "pipe", env: process.env }
        );
        expect(result.stderr.toString()).toBe("");
        expect(result.stdout.toString()).toContain("removed 1 of 1 planned entries");
        expect(fs.readdirSync(dir).filter((name) => name.startsWith(".tmp-reclaim-"))).toEqual([]);
        expect(fs.existsSync(join(dir, "pluggable/b-notes/notes.md"))).toBe(true);
    });
});

describe("tmp-reclaim never lists a pending aside copy", () => {
    test("a folder holding a pending request's aside folder is refused until the request is decided", () => {
        const scratch = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-aside-")));
        const asideDir = join(scratch, "rm-aside", "20261101-000000-1-abcd");
        fs.mkdirSync(asideDir, { recursive: true });
        fs.writeFileSync(join(asideDir, "0-x-copy.txt"), "x");
        const request: RmRequest = {
            id: "asdpnd",
            kind: "delete",
            createdAt: new Date().toISOString(),
            caller: null,
            cwd: scratch,
            reason: null,
            status: "pending",
            asideDir,
            targets: [
                {
                    path: join(scratch, "orig.txt"),
                    kind: "file",
                    rule: "default",
                    reason: "no rule allows it",
                    stored: join(asideDir, "0-x-copy.txt"),
                },
            ],
        };
        const protection = { ids: [], paths: [] };
        saveRmRequest(request);

        expect(judge(scratch, protection, new OpenFiles([]), pendingAsideDirs())).toBe("aside-pending");
        expect(judge(asideDir, protection, new OpenFiles([]), pendingAsideDirs())).toBe("aside-pending");

        saveRmRequest({ ...request, status: "denied" });
        expect(judge(scratch, protection, new OpenFiles([]), pendingAsideDirs())).not.toBe("aside-pending");
    });

    test("the guard right before an apply move reads the pending asides again, so one made during the scan counts", () => {
        const scratch = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-aside-late-")));
        const asideDir = join(scratch, "rm-aside", "20261101-000000-2-abcd");
        fs.mkdirSync(asideDir, { recursive: true });
        fs.writeFileSync(join(asideDir, "0-y-copy.txt"), "y");
        // The plan was judged before this request existed; the move guard must not trust that snapshot.
        expect(moveBlocker(scratch, { open: new OpenFiles([]) })).toBeNull();
        const request: RmRequest = {
            id: "asdlat",
            kind: "delete",
            createdAt: new Date().toISOString(),
            caller: null,
            cwd: scratch,
            reason: null,
            status: "pending",
            asideDir,
            targets: [
                {
                    path: join(scratch, "late.txt"),
                    kind: "file",
                    rule: "default",
                    reason: "no rule allows it",
                    stored: join(asideDir, "0-y-copy.txt"),
                },
            ],
        };
        saveRmRequest(request);

        expect(moveBlocker(scratch, { open: new OpenFiles([]) })).toBe("aside-pending");
        expect(moveBlocker(asideDir, { open: new OpenFiles([]) })).toBe("aside-pending");
        expect(moveBlocker(scratch, { open: new OpenFiles([join(scratch, "held.log")]), pending: [] })).toBe(
            "open-file"
        );
        expect(moveBlocker(join(scratch, "nothing-here"), { open: new OpenFiles([]), pending: [] })).toBe("gone");

        saveRmRequest({ ...request, status: "denied" });
        expect(moveBlocker(scratch, { open: new OpenFiles([]) })).toBeNull();
    });
});

describe("brief stack", () => {
    const prs = [
        { number: 1, headRefName: "feature/base", baseRefName: "main" },
        { number: 2, headRefName: "feature/middle", baseRefName: "feature/base" },
        { number: 3, headRefName: "feature/top", baseRefName: "feature/middle" },
    ];

    test("shows the middle PR's parent and child", () => {
        const text = formatStack({ pr: prs[1], openPrs: prs, defaultBranch: "main" });
        expect(text).toContain("#1 feature/base");
        expect(text).toContain("#3 feature/top");
        expect(text).toContain("Push the parent before the child.");
        expect(text).toContain("reply");
    });

    test("shows all direct children", () => {
        const openPrs = [...prs, { number: 4, headRefName: "feature/other", baseRefName: "feature/base" }];
        const text = formatStack({ pr: prs[0], openPrs, defaultBranch: "main" });
        expect(text).toContain("#2 feature/middle");
        expect(text).toContain("#4 feature/other");
    });

    test("uses one line for a standalone PR", () => {
        expect(formatStack({ pr: prs[0], openPrs: [prs[0]], defaultBranch: "main" })).toBe(
            "This PR is not part of a stack."
        );
    });

    test("stops a cycle without listing the current PR as its own parent", () => {
        const cycle = [
            { number: 5, headRefName: "feature/a", baseRefName: "feature/b" },
            { number: 6, headRefName: "feature/b", baseRefName: "feature/a" },
        ];
        const text = formatStack({ pr: cycle[0], openPrs: cycle, defaultBranch: "main" });
        expect(text).toContain("#6 feature/b");
        expect(text).toContain("cycle");
        expect(text).not.toContain("#5 feature/a");
    });
});

describe("one review state", () => {
    const NOW = Date.parse("2026-12-21T12:00:00Z");
    const at = (time: string) => (time.length > 5 ? time : `2026-12-21T${time}:00Z`);
    const author = (login: string) => ({ __typename: login.endsWith("-bot") ? "Bot" : "User", login });
    const page = <T>(nodes: T[], endCursor: string | null = null) => ({
        nodes,
        pageInfo: { hasNextPage: endCursor !== null, endCursor },
    });
    let ids = 0;
    const say = (login: string, time: string, body = "text", id = `C${++ids}`) => ({
        id,
        author: author(login),
        createdAt: at(time),
        body,
    });
    const review = (login: string, time: string, state = "COMMENTED", more: { body?: string; head?: string } = {}) => ({
        ...say(login, time, more.body ?? "review text", `R-${login}-${time}`),
        state,
        commit: { oid: more.head ?? "h2" },
        comments: page<{ replyTo: { id: string } | null }>(more.body === "" ? [{ replyTo: { id: "C0" } }] : []),
    });
    const thread = (comments: ReturnType<typeof say>[], resolvedBy?: string) => ({
        id: `T${++ids}`,
        path: "src/a.ts",
        line: 7,
        isResolved: resolvedBy !== undefined,
        resolvedBy: resolvedBy ? { login: resolvedBy } : null,
        opening: { nodes: comments.slice(0, 1) },
        latest: { nodes: comments, pageInfo: { hasPreviousPage: false } },
    });
    const check = (slug: string, conclusion: string | null, title = "") => ({
        status: conclusion ? "COMPLETED" : "IN_PROGRESS",
        conclusion,
        title,
        checkSuite: { app: { slug } },
    });
    const rawPr = (
        over: {
            threads?: ReturnType<typeof thread>[];
            reviews?: ReturnType<typeof review>[];
            comments?: ReturnType<typeof say>[];
            checks?: ReturnType<typeof check>[];
            rollup?: string | null;
            forcedAt?: string;
            fields?: Record<string, unknown>;
        } = {}
    ) => {
        const contexts = page(over.checks ?? [check("github-actions", "SUCCESS")]);
        const statusCheckRollup = over.rollup === null ? null : { state: over.rollup ?? "SUCCESS", contexts };
        return {
            number: 7,
            title: "fixture",
            state: "OPEN",
            isDraft: false,
            mergedAt: null,
            baseRefName: "master",
            headRefName: "feat/a",
            headRefOid: "h2",
            isCrossRepository: false,
            mergeable: "MERGEABLE",
            additions: 1,
            deletions: 1,
            reviewThreads: page(over.threads ?? []),
            reviews: page(over.reviews ?? []),
            comments: page(over.comments ?? []),
            commits: { nodes: [{ commit: { statusCheckRollup } }] },
            timelineItems: { nodes: over.forcedAt ? [{ createdAt: at(over.forcedAt) }] : [] },
            ...over.fields,
        };
    };
    const reply = (raw: ReturnType<typeof rawPr>) =>
        SafeJSON.stringify({ data: { viewer: { login: "alice" }, repository: { pullRequest: raw } } });
    /** Answers the repository read with `recent` and the PR reads with `pages`, in order. */
    const fakeGh = (pages: ReturnType<typeof rawPr>[], recent: Record<string, string> = {}): Gh => {
        const nodes = Object.entries(recent).map(([login, submittedAt]) => ({
            author: author(login),
            state: "COMMENTED",
            body: "review text",
            submittedAt,
        }));
        const repository = { pullRequests: { nodes: [{ reviews: { nodes } }] } };
        const left = [...pages];
        return async (args) =>
            args.some((arg) => arg.includes("pullRequests("))
                ? SafeJSON.stringify({ data: { repository } })
                : reply(left.length > 1 ? (left.shift() ?? left[0]) : left[0]);
    };
    const read = async (over: Over, recent: Record<string, string> = {}) => {
        const gh = fakeGh([rawPr(over)], recent);
        const pr = await readPr({ repo: "fixture/repo", pr: 7, gh });
        return { pr, reviewers: reviewersOf(pr, await readRecentReviewers({ repo: "fixture/repo", gh }), NOW) };
    };
    const blockers = async (over: Over, acknowledged?: Set<string>) => {
        const { pr, reviewers } = await read(over);
        return mergeBlockers(pr, reviewers, acknowledged);
    };
    const RECENT = "2026-12-20T10:00:00Z";
    const MAJOR = "_⚠️ Potential issue_ | _🟠 Major_\n\n**The lock is never released.**";
    const MEDIUM = "🧹 Quality | 🟡 Medium · confidence 80/100\n\nThis has a high cost for nobody.";

    test("every page is read; a moved head, a missing cursor and an error reply are errors, never a short state", async () => {
        const first = rawPr({ threads: [thread([say("rabbit-bot", "10:00")])] });
        const last = rawPr({ threads: [thread([say("bob", "10:00", MAJOR)])] });
        const more = (raw: ReturnType<typeof rawPr>, cursor: string | null) => ({
            ...raw,
            reviewThreads: { ...raw.reviewThreads, pageInfo: { hasNextPage: true, endCursor: cursor } },
        });
        const all = await readPr({ repo: "fixture/repo", pr: 7, gh: fakeGh([more(first, "c1"), last]) });
        expect(all.threads.map(({ comments }) => comments[0]?.author.login)).toEqual(["rabbit-bot", "bob"]);

        const moved = rawPr({ fields: { headRefOid: "h3" } });
        const failing: Array<[() => Gh, string]> = [
            [() => fakeGh([more(first, "c1"), moved]), "moved during the read"],
            [() => fakeGh([more(first, null)]), "without a cursor"],
            [() => async () => '{"data":{},"errors":[{"message":"rate limit"}]}', "rate limit"],
        ];

        for (const [gh, message] of failing) {
            await expect(readPr({ repo: "fixture/repo", pr: 7, gh: gh() })).rejects.toThrow(message);
            const [round] = await readRounds({ repo: "fixture/repo", prs: ["7"], gh: gh() });
            expect(round).toMatchObject({ ready: false });
            expect(round?.line).toStartWith("#7 ERR ");
        }
    });

    /** A PR read of `raw`, then `pages` for the node queries, one page per cursor. */
    const nodeGh = (
        raw: ReturnType<typeof rawPr>,
        pages: Array<ReturnType<typeof page>>
    ): { gh: Gh; queries: string[] } => {
        const queries: string[] = [];
        const left = [...pages];
        const gh: Gh = async (args) => {
            const query = args.find((arg) => arg.startsWith("query=")) ?? "";

            if (!query.includes("node(id:$id)")) {
                return reply(raw);
            }

            queries.push(query);
            return SafeJSON.stringify({ data: { node: { page: left.shift() } } });
        };
        return { gh, queries };
    };

    test("a thread with more comments than the first read gets every one, the opening first", async () => {
        const all = [1, 2, 3, 4].map((n) => say("bob", "10:00", `comment ${n}`, `C-${n}`));
        const cut = thread([all[0], all[3]]);
        cut.latest = { nodes: [all[3]], pageInfo: { hasPreviousPage: true } };
        const { gh, queries } = nodeGh(rawPr({ threads: [cut] }), [page(all.slice(0, 2), "c1"), page(all.slice(2))]);
        const pr = await readPr({ repo: "fixture/repo", pr: 7, gh });

        expect(pr.threads[0]?.comments.map(({ id }) => id)).toEqual(["C-1", "C-2", "C-3", "C-4"]);
        expect(queries).toHaveLength(2);
    });

    test("a failed step named after the first page of annotations still denies a green job", async () => {
        const annotation = (message: string, annotationLevel = "FAILURE") => ({
            annotationLevel,
            message,
            path: ".github",
        });
        const job = {
            ...check("github-actions", "SUCCESS"),
            id: "CR-1",
            name: "test (linux)",
            annotations: page([annotation("a notice", "WARNING")], "c1"),
        };
        const { gh } = nodeGh(rawPr({ checks: [job] }), [page([annotation("Process completed with exit code 1.")])]);
        const pr = await readPr({ repo: "fixture/repo", pr: 7, gh });

        expect(hiddenFailures(pr)).toEqual(["test (linux)"]);
    });

    test("a review that opens a thread after its first comment, a reply, is a review", async () => {
        const mixed = {
            ...review("rabbit-bot", "11:00", "COMMENTED", { body: "" }),
            comments: page<{ replyTo: { id: string } | null }>([{ replyTo: { id: "C0" } }], "c1"),
        };
        const { gh } = nodeGh(rawPr({ reviews: [mixed] }), [page([{ replyTo: null }])]);
        const pr = await readPr({ repo: "fixture/repo", pr: 7, gh });

        expect(pr.reviews[0]?.real).toBe(true);
    });

    test("a bot whose recent reviews have only inline findings is expected, one that only replied is not", async () => {
        const entry = (id: string, login: string) => ({
            id,
            author: author(login),
            state: "COMMENTED",
            body: "",
            submittedAt: RECENT,
        });
        const nodes = [entry("R-inline", "rabbit-bot"), entry("R-reply", "eve-bot")];
        const comments = [
            { id: "R-inline", comments: page([{ replyTo: null }]) },
            { id: "R-reply", comments: page([{ replyTo: { id: "C0" } }]) },
        ];
        const gh: Gh = async (args) =>
            args.some((arg) => arg.includes("pullRequests("))
                ? SafeJSON.stringify({ data: { repository: { pullRequests: { nodes: [{ reviews: { nodes } }] } } } })
                : SafeJSON.stringify({ data: { nodes: comments } });

        const recent = await readRecentReviewers({ repo: "fixture/repo", gh, now: NOW });

        expect([...recent]).toEqual([["rabbit-bot", RECENT]]);
    });

    test("a bot that reviewed the head and reviews it again is still at work", async () => {
        const { reviewers } = await read(
            { reviews: [review("rabbit-bot", "11:00")], checks: [check("rabbit-bot", null)] },
            { "rabbit-bot": RECENT }
        );

        expect(reviewers[0]).toMatchObject({ head: "running" });
        expect(settled(reviewers)).toBe(false);
    });

    test("--wait waits the whole time it was given, also when that is under 30 s", async () => {
        let clock = 0;
        const budgets: number[] = [];
        const rounds = await waitForRounds({
            minutes: 0.25,
            now: () => clock,
            sleep: async (ms) => {
                clock += ms;
            },
            read: async (readDeadline) => {
                budgets.push(readDeadline - clock);
                return [{ pr: "7", line: `read at ${clock}`, ready: false }];
            },
        });

        expect(rounds[0]?.line).toBe("read at 15000");
        expect(budgets).toEqual([30_000, 30_000]);
    });

    test("a hung GitHub read is killed at the shared deadline, and no read starts after it", async () => {
        const deadline = Date.now() + 150;
        const gh = ghUntil(deadline, [process.execPath, "-e", "await Bun.sleep(5000)"]);
        await expect(gh([])).rejects.toThrow("passed its deadline");
        await Bun.sleep(Math.max(0, deadline - Date.now()) + 1);
        await expect(gh([])).rejects.toThrow("deadline expired");
    });

    type Over = Parameters<typeof rawPr>[0];
    const botStates: Array<[string, Over, string, string, boolean]> = [
        [
            "a review of the head",
            { reviews: [review("rabbit-bot", "11:00")] },
            "reviewed",
            "COMMENTED 2026-12-21 12:00",
            true,
        ],
        [
            "a clean review, which leaves only a check",
            { checks: [check("rabbit-bot", "SUCCESS", "Finished")] },
            "reviewed",
            "clean",
            true,
        ],
        [
            "a refusal",
            { checks: [check("rabbit-bot", "NEUTRAL", "Review rate limited")] },
            "refused",
            "not reviewed: rate limited",
            true,
        ],
        [
            "a skip",
            { checks: [check("rabbit-bot", "SKIPPED", "Review skipped: 245 files")] },
            "refused",
            "not reviewed: skipped: 245 files",
            true,
        ],
        ["a review at work", { checks: [check("rabbit-bot", null)] }, "running", "reviews the head now", false],
        [
            "only replies in threads",
            { reviews: [review("rabbit-bot", "11:00", "COMMENTED", { body: "" })] },
            "none",
            "has not reviewed",
            false,
        ],
        [
            "a review of an older head",
            { reviews: [review("rabbit-bot", "09:00", "APPROVED", { head: "h1" })] },
            "none",
            "APPROVED at an older head",
            false,
        ],
        [
            "a review GitHub moved onto a force-pushed head",
            { reviews: [review("rabbit-bot", "09:00", "APPROVED")], forcedAt: "10:00" },
            "none",
            "APPROVED at an older head",
            false,
        ],
    ];

    test.each(botStates)("an expected bot with %s", async (_, over, head, text, ready) => {
        const { reviewers } = await read(over, { "rabbit-bot": RECENT });
        expect(reviewers).toHaveLength(1);
        expect(reviewers[0]).toMatchObject({ expected: true, head });
        expect(reviewers[0]?.text).toContain(text);
        expect(settled(reviewers)).toBe(ready);
    });

    test("a bot that reviewed nothing for 7 days is silent and nothing waits for it; a person is never expected", async () => {
        const { pr, reviewers } = await read(
            { reviews: [review("bob", "11:00", "APPROVED", { head: "h1" })] },
            { "eve-bot": "2026-12-09T10:00:00Z" }
        );
        expect(reviewers.map(({ login, expected }) => [login, expected])).toEqual([
            ["bob", false],
            ["eve-bot", false],
        ]);
        expect(roundLine(pr, reviewers)).toContain("eve-bot silent since 2026-12-09");
        expect(settled(reviewers)).toBe(true);
        expect(trainRow(pr, reviewers, { trunk: "master" }).ready).toBe(true);
    });

    test.each([
        [MAJOR, "high"],
        ["🔒 Security | 🟡 Medium · confidence 90/100\n\ntext", "security"],
        ["**issue (security):** the token is logged", "security"],
        ["<strong>Critical</strong>\n\ntext", "critical"],
        ["**<sub><sub>![P1 Badge](https://img.example/P1)</sub></sub>  The lock leaks**", "p1"],
        ["**High:** the lock leaks", "high"],
        [MEDIUM, null],
        ["![P2 Badge](https://img.example/P2) Rename this", null],
        ["High CPU use here, a critical bug and a security hole", null],
        ["**nitpick (non-blocking):** a security word in prose", null],
    ])("the label that blocks in %s is %s", (body, label) => {
        expect(blockingLabel(body)).toBe(label);
    });

    test("a merge stops for people, declared severities and body findings, whoever wrote them", async () => {
        const requested = review("bob", "09:00", "CHANGES_REQUESTED", { head: "h1" });
        expect(await blockers({ reviews: [requested] })).toEqual(["changes requested by bob"]);
        expect(await blockers({ reviews: [requested, review("bob", "10:00", "APPROVED")] })).toEqual([]);
        expect(
            await blockers({ reviews: [review("rabbit-bot", "09:00", "CHANGES_REQUESTED", { head: "h1" })] })
        ).toEqual([]);
        expect(await blockers({ reviews: [review("rabbit-bot", "09:00", "CHANGES_REQUESTED")] })).toHaveLength(1);

        const answered = (body: string, login: string) => thread([say(login, "09:00", body), say("alice", "10:00")]);
        expect(await blockers({ threads: [answered(MAJOR, "passer-bot")] })).toEqual([
            "open high thread: passer-bot src/a.ts:7",
        ]);
        expect(await blockers({ threads: [answered(MEDIUM, "rabbit-bot"), answered("why?", "bob")] })).toEqual([]);
        expect(await blockers({ threads: [thread([say("rabbit-bot", "09:00", MEDIUM)])] })).toEqual([]);
        expect(await blockers({ threads: [thread([say("bob", "09:00", "why?")])] })).toEqual([
            "a person waits for our answer: bob src/a.ts:7",
        ]);

        const question = say("bob", "09:00", "please wait with this", "C-bob");
        expect(await blockers({ comments: [question, say("alice", "10:00", "Round 2 summary")] })).toHaveLength(1);
        expect(await blockers({ comments: [question, say("alice", "10:00", "@bob done")] })).toEqual([]);
        expect(await blockers({ comments: [question] }, new Set(["C-bob"]))).toEqual([]);
    });

    test("a Major finding a review keeps outside the diff blocks until that review is acknowledged", async () => {
        const newer = [
            "## Review comments",
            '<summary><img alt="Outside diff" src="x"> · 1</summary>',
            "<li><div><strong>The case is created in the wrong project.</strong></div>",
            "<div><code>src/a.ts</code>, lines <code>661</code> · <strong>Data Integrity</strong> · <strong>Major</strong> · <strong>Quick win</strong></div>",
            "</li>",
            "---",
            "Prompt to fix all issues",
        ].join("\n");
        const older =
            "<summary>⚠️ Outside diff range comments (1)</summary>\n\n`12-20`: _⚠️ Potential issue_ | _🟠 Major_\n";

        for (const body of [newer, older]) {
            const reviews = [review("rabbit-bot", "09:00", "COMMENTED", { body })];
            expect(await blockers({ reviews })).toHaveLength(1);
            expect(await blockers({ reviews }, new Set(["R-rabbit-bot-09:00"]))).toEqual([]);
        }

        const minor = review("rabbit-bot", "09:00", "COMMENTED", { body: older.replace("🟠 Major", "🟡 Minor") });
        expect(await blockers({ reviews: [minor] })).toEqual([]);
        const { pr, reviewers } = await read({ reviews: [minor] });
        expect(auditPr(pr, reviewers).problems).toBe(1);
        expect(auditPr(pr, reviewers, { acknowledged: new Set([minor.id]) }).problems).toBe(0);
    });

    test("the audit counts what waits for us and lists a deferral, whoever resolved the thread", async () => {
        const [ours, theirs] = [say("alice", "10:00", "fixed"), say("rabbit-bot", "11:00", "this is still wrong")];
        const opening = (login = "rabbit-bot") => say(login, "09:00", MEDIUM);
        const cases: Array<[ReturnType<typeof thread>, number, string]> = [
            [thread([opening()]), 1, "unanswered open thread by rabbit-bot"],
            [thread([opening(), ours, theirs]), 1, "answered our answer on an open thread"],
            [thread([opening(), ours, theirs], "alice"), 1, "the last word is from rabbit-bot"],
            [thread([opening(), ours, theirs], "rabbit-bot[bot]"), 0, ""],
            [thread([opening()], "rabbit-bot[bot]"), 1, "without an answer"],
            [thread([opening()], "alice"), 0, ""],
            [thread([opening(), say("bob", "12:00", "why not?")], "alice"), 1, "bob commented on a thread we resolved"],
            [thread([opening("bob")], "alice"), 1, "thread by bob resolved by alice without an answer"],
            [thread([opening(), ours]), 0, "open with our answer: rabbit-bot"],
            [thread([say("rabbit-bot", "09:00", MAJOR), ours]), 1, "open high thread by rabbit-bot, answered by us"],
        ];

        for (const [entry, problems, text] of cases) {
            const { pr, reviewers } = await read({ threads: [entry] });
            const audit = auditPr(pr, reviewers);
            expect(audit.problems, text).toBe(problems);
            expect(audit.lines.join("\n")).toContain(text);
        }

        const merged = { state: "MERGED", mergedAt: at("08:00") };
        const late = await read({ threads: [thread([opening(), ours], "alice")], fields: merged });
        expect(auditPr(late.pr, late.reviewers).problems).toBe(0);
        const missed = await read({ threads: [thread([opening()])], fields: merged });
        expect(auditPr(missed.pr, missed.reviewers).lines.join("\n")).toContain(
            "after the merge, unanswered open thread"
        );
    });

    test("an edited comment is no event, a new answer or a resolved thread is one", async () => {
        const opening = say("rabbit-bot", "09:00", MEDIUM, "C-1");
        const base = { ...thread([opening]), id: "T-1" };
        const line = async (over: Over) => {
            const { pr, reviewers } = await read(over);
            return { pr: "7", line: roundLine(pr, reviewers), ready: true };
        };
        const seen = new Map<string, string>();
        expect(changedLines(seen, [await line({ threads: [base] })])).toHaveLength(1);
        const edited = { ...opening, body: `${MEDIUM}\nAddressed in commit 1234567` };
        expect(changedLines(seen, [await line({ threads: [{ ...thread([edited]), id: "T-1" }] })])).toEqual([]);
        const answered = { ...thread([opening, say("rabbit-bot", "10:00", "and here")]), id: "T-1" };
        expect(changedLines(seen, [await line({ threads: [answered] })])).toHaveLength(1);
        const resolved = { ...answered, isResolved: true };
        expect(changedLines(seen, [await line({ threads: [resolved] })])).toHaveLength(1);
    });

    test("a merge needs green CI: a head on which only review bots ran has none, and only that has a way out", async () => {
        const refusals = async (over: Over, ciSeen?: string) => {
            const gh = fakeGh([rawPr(over)], { "rabbit-bot": RECENT });
            return (await mergeGate({ repo: "fixture/repo", pr: 7, gh, ciSeen })).refusals.join("; ");
        };
        const botOnly = { checks: [check("rabbit-bot", "SUCCESS", "Finished")] };
        expect(await refusals({})).toBe("");
        expect(await refusals(botOnly)).toContain("CI of the head is NONE");
        expect(await refusals({ rollup: null })).toContain("CI of the head is NONE");
        expect(await refusals(botOnly, "the suite on Devbox")).toBe("");
        expect(await refusals({ rollup: "FAILURE" }, "seen")).toContain("CI of the head is FAILURE");
        expect(await refusals({ rollup: "PENDING" }, "seen")).toContain("CI of the head is PENDING");
        expect(await refusals({ reviews: [review("bob", "09:00", "CHANGES_REQUESTED")] })).toBe(
            "changes requested by bob"
        );
        const { pr, reviewers } = await read({ rollup: "ERROR" });
        expect(ciOf(pr, reviewers)).toBe("FAILURE");
    });

    test("a green job whose test step failed under continue-on-error is no green CI, and the place is named", async () => {
        const error = (message: string, path: string, line: number) => ({
            annotationLevel: "FAILURE",
            message,
            path,
            location: { start: { line } },
        });
        const job = (...annotations: ReturnType<typeof error>[]) => ({
            ...check("github-actions", "SUCCESS"),
            name: "test (linux)",
            annotations: { nodes: annotations },
        });
        const refusals = async (checks: ReturnType<typeof job>[], ciSeen?: string) => {
            const gh = fakeGh([rawPr({ checks })], { "rabbit-bot": RECENT });
            return (await mergeGate({ repo: "fixture/repo", pr: 7, gh, ciSeen })).refusals.join("; ");
        };
        const exit = error("Process completed with exit code 1.", ".github", 90);
        const failed = job(exit, error("Expected: 2", "src/a.test.ts", 31), error("Expected: 2", "src/a.test.ts", 31));

        expect(await refusals([failed])).toBe(
            "the CI of the head is HIDDEN_FAILURE: a step failed in the green job test (linux) (src/a.test.ts:31) (--ci-seen says what ran instead)"
        );
        expect(await refusals([failed], "the same test fails on master")).toBe("");
        // A test that prints an error of its own, in a step that passed, and a warning about the runner.
        const warning = { ...error("Node.js 20 is deprecated.", ".github", 2), annotationLevel: "WARNING" };
        expect(await refusals([job(error("a fixture fails", "src/a.test.ts", 8), warning)])).toBe("");

        const { pr, reviewers } = await read({ checks: [failed] });
        const row = trainRow(pr, reviewers, { trunk: "master" });
        expect(row).toMatchObject({ ci: "HIDDEN_FAILURE", ready: false });
    });

    test("a check that got no PR number, or an argument it does not know, fails instead of passing on nothing", () => {
        const spec = { usage: "usage: fixture", values: ["--wait"], switches: ["--bodies"] };
        expect(parsePrArgs(["--run", "9", "#7", "--bodies", "8", "--wait", "3"], spec)).toEqual(["7", "8"]);
        expect(() => parsePrArgs(["--bodies"], spec)).toThrow("no PR number");
        expect(() => parsePrArgs(["--bots", "7"], spec)).toThrow("unknown argument --bots");
        expect(() => parsePrArgs(["7", "--wait"], spec)).toThrow("--wait needs a value");
    });

    describe("the merge train", () => {
        type Fields = { number: number; headRefName: string; baseRefName?: string; isCrossRepository?: boolean };
        const row = async (fields: Fields, over: Over = {}, recent = {}) => {
            const { pr, reviewers } = await read({ ...over, fields: { ...fields } }, recent);
            return trainRow(pr, reviewers, { trunk: "master" });
        };
        const numbers = (rows: Awaited<ReturnType<typeof row>>[]) =>
            trainOrder(rows, "master").order.map(({ number }) => number);

        test("a PR waits for a bot at work and for its first review, never for the review of a newer head", async () => {
            const fields = { number: 1, headRefName: "a" };
            const recent = { "rabbit-bot": RECENT };
            expect((await row(fields, {}, recent)).waits).toEqual(["rabbit-bot"]);
            expect((await row(fields, { checks: [check("rabbit-bot", null)] }, recent)).waits).toEqual(["rabbit-bot"]);
            const reviewed = { reviews: [review("rabbit-bot", "09:00", "COMMENTED", { head: "h1" })] };
            expect((await row(fields, reviewed, recent)).ready).toBe(true);
            const limited = { checks: [check("rabbit-bot", "NEUTRAL", "Review rate limited"), check("ci", "SUCCESS")] };
            expect((await row(fields, limited, recent)).ready).toBe(true);
        });

        test("a fork PR from the trunk and a base loop sort without throwing and are named as invalid stacks", async () => {
            const fork = await row({ number: 2, headRefName: "master", isCrossRepository: true });
            const a = await row({ number: 3, headRefName: "x", baseRefName: "y" });
            const b = await row({ number: 4, headRefName: "y", baseRefName: "x" });
            const child = await row({ number: 5, headRefName: "z", baseRefName: "x" });
            const { order, cyclic } = trainOrder([fork, a, b, child], "master");
            expect(order.map(({ number }) => number)).toEqual([2]);
            expect([...cyclic].sort()).toEqual([3, 4, 5]);
        });

        test("a stacked PR joins the order only when its own gate and its parent's pass", async () => {
            const parent = { number: 6, headRefName: "feat/p" };
            const child = { number: 7, headRefName: "feat/c", baseRefName: "feat/p" };
            expect(numbers([await row(parent), await row(child)])).toEqual([6, 7]);
            expect(numbers([await row(parent), await row(child, { rollup: "FAILURE" })])).toEqual([6]);
            expect(numbers([await row(parent, { rollup: "FAILURE" }), await row(child)])).toEqual([]);
        });
    });
});

describe("the lean lead: briefs, review base, stacks and worktrees", () => {
    const meta = {
        number: 7,
        title: "a $& and {{PR}} title",
        headRefName: "feature/top",
        baseRefName: "main",
        changedFiles: 2,
    };
    /** A `gh` on PATH that answers from a table: the first key that the argument line contains wins. */
    const fakeGh = (dir: string, answers: Array<[string, unknown]>) => {
        const bin = join(dir, "bin");
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(
            join(bin, "gh"),
            [
                `#!${process.execPath}`,
                `const answers = ${SafeJSON.stringify(answers, { strict: true })};`,
                "const line = process.argv.slice(2).join(' ');",
                "const hit = answers.find(([key]) => line.includes(key));",
                "if (!hit) { console.error('no fixture for ' + line); process.exit(1); }",
                "process.stdout.write(typeof hit[1] === 'string' ? hit[1] : JSON.stringify(hit[1]));",
            ].join("\n"),
            { mode: 0o755 }
        );
        return { ...env.getProcessEnv(), PATH: `${bin}:${env.getProcessEnv().PATH}` };
    };
    const scratch = (name: string) => fs.realpathSync(fs.mkdtempSync(join(tmpdir(), name)));
    const git = (cwd: string, ...args: string[]) => {
        const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], {
            stdout: "pipe",
            stderr: "pipe",
            env: env.getProcessEnv(),
        });
        expect(result.exitCode, `${args.join(" ")}: ${result.stderr}`).toBe(0);
        return result.stdout.toString().trim();
    };
    const repository = (dir: string) => {
        fs.mkdirSync(dir, { recursive: true });
        git(dir, "init", "-q", "-b", "main");
        git(dir, "config", "user.email", "alice@example.com");
        git(dir, "config", "user.name", "alice");
        return (file: string, text: string, subject = `change ${file}`) => {
            fs.mkdirSync(dirname(join(dir, file)), { recursive: true });
            fs.writeFileSync(join(dir, file), text);
            git(dir, "add", "--", file);
            git(dir, "commit", "-qm", subject, "--", file);
            return git(dir, "rev-parse", "HEAD");
        };
    };
    const script = (
        name: string,
        args: string[],
        options: { env?: Record<string, string | undefined>; cwd?: string } = {}
    ) => {
        const result = Bun.spawnSync([process.execPath, join(import.meta.dir, name), ...args], {
            stdout: "pipe",
            stderr: "pipe",
            env: options.env ?? env.getProcessEnv(),
            cwd: options.cwd,
        });
        return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
    };

    test("one brief per worker kind, and a title with $& or braces stays as written", () => {
        const dir = scratch("babysit-worker-brief-");
        fs.writeFileSync(
            join(dir, "run.json"),
            SafeJSON.stringify({ repo: "owner/repo", main: dir, verify: ["read it", ["bun", "test", "a b.ts"]] })
        );
        const gh = fakeGh(dir, [
            ["pr view", meta],
            ["/files?", [[{ filename: "src/a.ts" }]]],
            ["/pulls?", [[]]],
            ["default_branch", "main"],
        ]);
        const brief = (...args: string[]) => {
            const out = join(dir, "brief.md");
            const result = script("fill-brief.ts", ["--run", dir, "--pr", "7", "--out", out, ...args], { env: gh });
            return { ...result, text: result.code === 0 ? fs.readFileSync(out, "utf8") : "" };
        };

        const claude = brief();
        expect(claude.code, claude.err).toBe(0);
        expect(claude.text).toContain("## Rules for a Claude worker");
        expect(claude.text).toContain("ends within 170 s");
        expect(claude.text).toContain('Set `model` to "Claude Sonnet 5.6"');
        expect(claude.text).toContain("a $& and {{PR}} title");
        expect(claude.text).toContain("`bun test 'a b.ts'`");
        expect(claude.text).toContain("tools github round check");
        expect(claude.text).not.toContain("review-loop");
        expect(brief("--worker", "codex", "--model", "m").text).toContain("## Rules for a Codex worker");
        expect(brief("--worker", "grok", "--model", "m").text).toContain("## Rules for a Grok worker");
        expect(brief("--worker", "codex").code).toBe(2);
        expect(brief("--worker", "other").code).toBe(2);
    });

    test("a post-merge review diffs from the PR's base, so a rebase merge keeps every commit", () => {
        const dir = scratch("babysit-rebase-merge-");
        const wt = join(dir, "wt");
        const commit = repository(wt);
        const base = commit("base.txt", "base\n");
        commit("src/one.ts", "1\n");
        commit("src/two.ts", "2\n");
        const last = commit("src/three.ts", "3\n");
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "owner/repo", main: wt }));
        const files = ["src/one.ts", "src/two.ts", "src/three.ts"].map((filename) => ({ filename }));
        const none = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
        const pull = {
            data: {
                viewer: { login: "alice" },
                repository: {
                    pullRequest: {
                        headRefOid: last,
                        reviewThreads: none,
                        reviews: none,
                        comments: none,
                        commits: { nodes: [] },
                        timelineItems: { nodes: [] },
                    },
                },
            },
        };
        const gh = fakeGh(dir, [
            [
                "pr view",
                {
                    title: "t",
                    body: "why this PR exists",
                    baseRefName: "main",
                    mergeCommit: { oid: last },
                    files: [{ path: "src/three.ts" }],
                },
            ],
            ["graphql", pull],
            ["/files?", [files]],
            [".base.sha", base],
        ]);
        const result = script("review-brief.ts", ["--run", dir, "--pr", "7", "--wt", wt, "--post-merge"], { env: gh });

        expect(result.code, result.err).toBe(0);
        expect(result.out).toContain(`--base ${base} --paths src/one.ts src/two.ts src/three.ts`);
        expect(fs.readFileSync(join(dir, "steer-review-7.md"), "utf8")).toContain("why this PR exists");

        const delegated = script(
            "review-brief.ts",
            ["--run", dir, "--pr", "7", "--wt", wt, "--post-merge", "--delegate"],
            { env: gh }
        );

        expect(delegated.code, delegated.err).toBe(0);
        expect(delegated.out).toContain("3 files, +3 -0");
        const manifest = fs.readFileSync(join(dir, "steer-review-7.md"), "utf8");
        expect(manifest).toContain(`git diff --no-textconv --no-ext-diff ${base}...${last} -- <path>`);
        expect(manifest).toContain("- src/one.ts +1 -0");
    });

    test("the judge pack of a child round claims only its own commit, not the merged parent's", () => {
        const dir = scratch("babysit-judge-stack-");
        const commit = repository(dir);
        commit("base.txt", "base\n");
        git(dir, "branch", "parent");
        git(dir, "switch", "-qc", "child");
        const start = commit("child.ts", "child\n", "feat: the child");
        git(dir, "switch", "-q", "parent");
        commit("parent.ts", "parent\n", "fix: the parent's own fix");
        git(dir, "switch", "-q", "child");
        git(dir, "merge", "-q", "--no-ff", "-m", "Merge parent", "parent");
        commit("child.ts", "child fixed\n", "fix: the child's fix");
        const result = script("judge-pack.ts", ["--wt", dir, "--range", `${start}..HEAD`]);

        expect(result.code, result.err).toBe(0);
        expect(result.out).toContain("fix: the child's fix");
        expect(result.out).not.toContain("fix: the parent's own fix");
        expect(result.out).not.toContain("+++ b/parent.ts");
    });

    test("a child in a stack is told to port a higher PR's fix", () => {
        const prs = [
            { number: 1, headRefName: "feature/base", baseRefName: "main" },
            { number: 2, headRefName: "feature/top", baseRefName: "feature/base" },
        ];
        expect(formatStack({ pr: prs[0], openPrs: prs, defaultBranch: "main" })).toContain("port that code");
        expect(formatStack({ pr: prs[1], openPrs: prs, defaultBranch: "main" })).not.toContain("port that code");
    });

    test("a file where the integration branch is only newer is not reported", () => {
        const dir = scratch("babysit-only-newer-");
        const commit = repository(dir);
        commit("a.txt", "one\n");
        git(dir, "branch", "pr");
        git(dir, "branch", "unified");
        git(dir, "switch", "-q", "pr");
        commit("a.txt", "two\n");
        git(dir, "switch", "-q", "unified");
        commit("a.txt", "two\n", "the same fix");
        commit("a.txt", "three\n", "later work on the same line");

        expect(behindUnified({ cwd: dir, branch: "unified", refs: ["pr"] })).toEqual([]);
    });

    test("a version that only a merged side branch held does not count as held by the integration branch", () => {
        const dir = scratch("babysit-side-branch-");
        const commit = repository(dir);
        commit("a.txt", "one\n");
        git(dir, "branch", "pr");
        git(dir, "branch", "unified");
        git(dir, "branch", "side");
        git(dir, "switch", "-q", "pr");
        commit("a.txt", "two\n");
        git(dir, "switch", "-q", "side");
        commit("a.txt", "two\n", "the same content on a side branch");
        git(dir, "switch", "-q", "unified");
        commit("other.txt", "unified\n");
        // The merge keeps neither side's version, so unified never held the fix.
        git(dir, "merge", "-q", "--no-commit", "--no-ff", "side");
        fs.writeFileSync(join(dir, "a.txt"), "one\nunified\n");
        git(dir, "add", "a.txt");
        git(dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "merge side by hand");

        expect(behindUnified({ cwd: dir, branch: "unified", refs: ["pr"] })[0]?.conflicted).toEqual(["a.txt"]);
    });

    test("the same content with another file mode does not count as held", () => {
        const dir = scratch("babysit-mode-");
        const commit = repository(dir);
        commit("a.sh", "one\n");
        git(dir, "branch", "pr");
        git(dir, "branch", "unified");
        git(dir, "switch", "-q", "pr");
        git(dir, "update-index", "--chmod=+x", "a.sh");
        fs.chmodSync(join(dir, "a.sh"), 0o755);
        commit("a.sh", "two\n");
        git(dir, "switch", "-q", "unified");
        commit("a.sh", "two\n", "the content without the mode");
        commit("a.sh", "three\n", "later work");

        const [behind] = behindUnified({ cwd: dir, branch: "unified", refs: ["pr"] });

        expect(behind?.lacking).toEqual(["a.sh"]);
    });

    test("a file name outside ASCII is judged and named like any other", () => {
        const dir = scratch("babysit-names-");
        const commit = repository(dir);
        commit("příklad.txt", "one\n");
        commit("další.txt", "one\n");
        git(dir, "branch", "pr");
        git(dir, "branch", "unified");
        git(dir, "switch", "-q", "pr");
        commit("příklad.txt", "two\n");
        commit("další.txt", "two\n");
        git(dir, "switch", "-q", "unified");
        commit("příklad.txt", "two\n", "the same change");
        commit("příklad.txt", "three\n", "later work");

        const [behind] = behindUnified({ cwd: dir, branch: "unified", refs: ["pr"] });

        expect(behind?.lacking).toEqual(["další.txt"]);
        expect(behind?.conflicted).toEqual([]);
    });

    test("the worktree estimate keeps the worktree mode with 11 GB free and ten workers", () => {
        const result = script("mode.ts", ["--free-gb", "11", "--workers", "10", "--json"]);
        expect(SafeJSON.parse(result.out)).toMatchObject({ mode: "worktree" });
    });

    test("setup links every nested node_modules, and tells a non-worktree folder from a dirty one", () => {
        const dir = scratch("babysit-setup-nested-");
        const main = join(dir, "main");
        const commit = repository(main);
        commit("package.json", "{}\n");
        commit("packages/kit/package.json", "{}\n");
        fs.mkdirSync(join(main, "packages/kit/node_modules"), { recursive: true });
        git(main, "remote", "add", "origin", main);
        const worktrees = join(dir, "worktrees");
        fs.mkdirSync(join(worktrees, "bs-8"), { recursive: true });
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "owner/repo", main, worktrees }));

        const stray = script("setup-wt.ts", ["--run", dir, "--pr", "8", "--branch", "main"]);
        expect(stray.err).toContain("exists but is no worktree");

        const fresh = script("setup-wt.ts", ["--run", dir, "--pr", "9", "--branch", "main"]);
        expect(fresh.code, fresh.err).toBe(0);
        expect(fs.lstatSync(join(worktrees, "bs-9/packages/kit/node_modules")).isSymbolicLink()).toBe(true);
    });

    const landing = (name: string, card: Record<string, unknown>) => {
        const dir = scratch(name);
        const main = join(dir, "main");
        const commit = repository(main);
        const base = commit("base.txt", "base\n");
        git(main, "switch", "-qc", "feature");
        const head = commit("feature.txt", "feature\n", "feat: the feature");
        git(main, "switch", "-q", "main");
        git(main, "remote", "add", "origin", main);
        const wt = join(dir, "wt");
        git(main, "worktree", "add", "-q", "--detach", wt, base);
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "owner/repo", main, ...card }));
        return { dir, wt, base, head };
    };
    const view = ["pr view", { headRefName: "feature", baseRefName: "main", state: "OPEN" }] as [string, unknown];

    test("land refuses a run card whose checks are only prose instead of running it in a shell", () => {
        const { dir, wt } = landing("babysit-land-prose-", { verify: ["run the unit tests"] });
        const result = script("land.ts", ["--run", dir, "--pr", "7", "--wt", wt], { env: fakeGh(dir, [view]) });

        expect(result.code).toBe(1);
        expect(result.err).toContain("holds only text");
    });

    test("land leaves the worktree where it was when the reviews are of another head", () => {
        const { dir, wt, base } = landing("babysit-land-moved-", {});
        const none = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
        const pullRequest = {
            headRefOid: "0000000000000000000000000000000000000000",
            reviewThreads: none,
            reviews: none,
            comments: none,
            commits: { nodes: [] },
            timelineItems: { nodes: [] },
        };
        const gh = fakeGh(dir, [
            view,
            ["n=7", { data: { viewer: { login: "alice" }, repository: { pullRequest } } }],
            ["graphql", { data: { repository: { pullRequests: { nodes: [] } } } }],
        ]);
        const result = script("land.ts", ["--run", dir, "--pr", "7", "--wt", wt, "--merge", "--ci-seen", "local run"], {
            env: gh,
        });

        expect(result.err).toContain("the reviews and the CI are of 000000000");
        expect(git(wt, "rev-parse", "HEAD")).toBe(base);
    });
});

describe("one round as one transaction", () => {
    const scratch = (name: string) => fs.realpathSync(fs.mkdtempSync(join(tmpdir(), name)));
    const author = (login: string, kind = "Bot") => ({ __typename: kind, login });
    const item = (threadId: string, over: Record<string, unknown> = {}) => ({
        threadId,
        reviewer: "some-linter",
        where: threadId + ".ts:1",
        title: "title",
        context: "context",
        severity: "major",
        verdict: "fixed",
        commits: ["abcdef123"],
        howFixed: "how",
        reply: "Fixed " + threadId,
        confidence: 90,
        ...over,
    });
    const replyFile = (items: unknown[]) => ({ pr: 1, round: 1, model: "fixture", intro: "Round 1.", items });

    /** A PR branch with one judged commit on top of origin, in a repository with this one's gate scripts faked. */
    function fixture(options: { tests?: "pass" | "fail"; post?: boolean; stalls?: boolean } = {}) {
        const dir = scratch("babysit-round-");
        const wt = join(dir, "wt");
        const git = (...args: string[]) => {
            const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-C", wt, ...args], {
                stdout: "pipe",
                stderr: "pipe",
                env: env.getProcessEnv(),
            });
            expect(result.exitCode, result.stderr.toString()).toBe(0);
            return result.stdout.toString().trim();
        };
        const put = (file: string, text: string) => {
            fs.mkdirSync(dirname(join(wt, file)), { recursive: true });
            fs.writeFileSync(join(wt, file), text);
        };
        const commit = (file: string, text: string) => {
            put(file, text);
            git("add", "--", file);
            git("commit", "-qm", "change " + file);
            return git("rev-parse", "HEAD");
        };
        fs.mkdirSync(wt);
        git("init", "-q");
        git("config", "user.name", "alice");
        git("config", "user.email", "alice@example.com");
        put("scripts/git/check-commits.ts", 'console.log("0 with a subject to fix");\n');
        put("scripts/test.ts", "process.exit(" + (options.tests === "fail" ? 1 : 0) + ");\n");
        put("src/a.test.ts", "// sibling test\n");
        git("add", "--", "scripts", "src");
        const base = commit("src/a.ts", "export const a = 1;\n");
        git("update-ref", "refs/remotes/origin/pr-head", base);
        git("update-ref", "refs/remotes/origin/main", base);
        const head = commit("src/a.ts", "export const a = 2;\n");
        fs.writeFileSync(
            join(dir, "run.json"),
            SafeJSON.stringify({ repo: "genesiscz/GenesisTools", main: wt, post: options.post ?? false })
        );
        fs.writeFileSync(join(dir, "replies.json"), SafeJSON.stringify(replyFile([item("PRRT_1")])));
        const calls = join(dir, "calls.txt");
        const checks = join(dir, "checks.txt");
        const preload = join(dir, "preload.ts");
        const view = SafeJSON.stringify({ headRefName: "pr-head", baseRefName: "main" }, { strict: true });
        fs.writeFileSync(
            preload,
            [
                "import {mock} from 'bun:test';import * as fs from 'node:fs';",
                "const versions=await import(" + SafeJSON.stringify(join(import.meta.dir, "versions.ts")) + ");",
                "mock.module(" +
                    SafeJSON.stringify(join(import.meta.dir, "versions.ts")) +
                    ",()=>({...versions,ensureConfigHooks:()=>'fixture',newExecutablesStall:async()=>" +
                    String(options.stalls ?? false) +
                    "}));",
                "const real=Bun.spawnSync;const ok=(out='')=>({exitCode:0,stdout:Buffer.from(out),stderr:Buffer.alloc(0)});",
                "Bun.spawnSync=(args,opts)=>{",
                "if(args[0]==='gh') return ok(" + SafeJSON.stringify(view) + ");",
                "if(args[0]==='git'&&(args.includes('push')||args.includes('fetch'))){if(args.includes('push'))fs.appendFileSync(" +
                    SafeJSON.stringify(calls) +
                    ",args.join(' ')+'\\n');return ok();}",
                "if(args[0]!=='git'&&!/check-commits|scripts.test/.test(args[1])){fs.appendFileSync(" +
                    SafeJSON.stringify(checks) +
                    ",args.join(' ')+'\\n');return ok();}",
                "return real(args,opts);};",
            ].join("\n")
        );
        const integrate = (...flags: string[]) => {
            const result = Bun.spawnSync(
                [
                    process.execPath,
                    "--preload",
                    preload,
                    join(import.meta.dir, "integrate.ts"),
                    ...["--run", dir, "--wt", wt, "--pr", "1", "--replies", join(dir, "replies.json")],
                    ...flags,
                ],
                { stdout: "pipe", stderr: "pipe", env: env.getProcessEnv(), timeout: 30_000 }
            );
            return { code: result.exitCode, out: result.stdout.toString() + result.stderr.toString() };
        };
        const pushes = () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n") : []);
        return { dir, wt, base, head, commit, integrate, pushes, checks };
    }

    test("a reply file with a problem stops the round before anything is pushed", () => {
        for (const bad of [
            "{ not json",
            SafeJSON.stringify(replyFile([item("PRRT_1", { verdict: "done" })])),
            SafeJSON.stringify({ ...replyFile([item("PRRT_1")]), pr: 2 }),
            null,
        ]) {
            const round = fixture();

            if (bad === null) {
                fs.unlinkSync(join(round.dir, "replies.json"));
            } else {
                fs.writeFileSync(join(round.dir, "replies.json"), bad);
            }

            const result = round.integrate();
            expect(result.code, result.out).toBeGreaterThan(0);
            expect(round.pushes(), result.out).toEqual([]);
        }
    });

    test("a reply file of the wrong shape or of another round stops with its problem and pushes nothing", () => {
        for (const [bad, problem] of [
            ["null", "the top level is not an object"],
            [SafeJSON.stringify(replyFile([null])), "items[0]: expected an object"],
            [SafeJSON.stringify({ ...replyFile([item("PRRT_1")]), round: 2 }), "round 2, not #1 round 1"],
        ]) {
            const round = fixture();
            fs.writeFileSync(join(round.dir, "replies.json"), bad);
            const result = round.integrate();
            expect(result.code, result.out).toBe(2);
            expect(result.out).toContain(problem);
            expect(round.pushes()).toEqual([]);
        }
    });

    test("an untracked source file stops the round, because the gates would read what the commit does not hold", () => {
        const round = fixture();
        fs.writeFileSync(join(round.wt, "src/helper.ts"), "export const b = 1;\n");
        fs.writeFileSync(join(round.wt, "notes.md"), "notes\n");
        const result = round.integrate();
        expect(result.code, result.out).toBe(1);
        expect(result.out).toContain("?? src/helper.ts");
        expect(result.out).not.toContain("notes.md");
        expect(round.pushes()).toEqual([]);
    });

    test("while new executables stall, Biome runs from the main checkout, never as a fresh binary of the worktree", () => {
        const round = fixture({ stalls: true });
        const result = round.integrate("--no-push-hooks");
        expect(result.code, result.out).toBe(0);
        expect(fs.readFileSync(round.checks, "utf8").split("\n")[0]).toBe(
            `${join(round.wt, "node_modules/.bin/biome")} check --no-errors-on-unmatched src/a.ts`
        );
    });
    test("Swift test files are reported as not run, with their command, and never reach bun test", () => {
        const round = fixture();
        round.commit("pkg/Package.swift", "// package\n");
        round.commit("pkg/Tests/XTests/FooTests.swift", "// swift test\n");
        const result = round.integrate();
        expect(result.code, result.out).toBe(0);
        expect(result.out).toContain("$ bun scripts/test.ts src/a.test.ts → exit 0");
        expect(result.out).toContain("1 Swift test file(s) NOT run here:");
        expect(result.out).toContain("pkg/Tests/XTests/FooTests.swift");
        expect(result.out).toContain("swift-slot.ts -- swift test --package-path pkg");
    });

    test("a rerun never pushes a head its round did not judge", () => {
        const round = fixture();
        const move = (sha: string) =>
            Bun.spawnSync(["git", "-C", round.wt, "update-ref", "refs/remotes/origin/pr-head", sha], {
                env: env.getProcessEnv(),
            });
        expect(round.integrate().code).toBe(0);
        // somebody else pushes on top of the judged head, and the worker commits on top of that
        move(round.commit("src/b.ts", "export const b = 1;\n"));
        round.commit("src/a.ts", "export const a = 3;\n");
        const again = round.integrate();
        expect(again.code, again.out).toBe(0);
        expect(again.out).toContain("nothing more is pushed");
        expect(round.pushes()).toHaveLength(1);

        // the judged head is gone from the remote
        move(round.base);
        const gone = round.integrate();
        expect(gone.code, gone.out).toBe(1);
        expect(gone.out).toContain("no longer holds it");
        expect(round.pushes()).toHaveLength(1);
    });

    test("a reply file that marks a deferral with the old flag is still accepted", () => {
        const round = fixture();
        const old = item("PRRT_1", { verdict: "belongs-elsewhere", deferred: true, reply: "waits for round 4" });
        fs.writeFileSync(join(round.dir, "replies.json"), SafeJSON.stringify(replyFile([old])));
        const result = round.integrate();
        expect(result.code, result.out).toBe(0);
        const saved = fs.readFileSync(join(round.dir, "vault/1-r1-replies.json"), "utf8");
        expect(saved).toContain('"verdict": "deferred"');
        expect(saved).toContain('"reason": "waits for round 4"');
    });

    test("a failing test beside a changed file stops the push", () => {
        const round = fixture({ tests: "fail" });
        const result = round.integrate();
        expect(result.code, result.out).toBe(1);
        expect(result.out).toContain("src/a.test.ts");
        expect(round.pushes()).toEqual([]);
    });

    test("the judged commit is pushed once over HTTPS, and a later commit of the worker waits for its round", () => {
        const round = fixture();
        const first = round.integrate();
        expect(first.code, first.out).toBe(0);
        expect(first.out).toContain("held");
        expect(round.pushes()).toHaveLength(1);
        expect(round.pushes()[0]).toContain("pushurl=https://github.com/genesiscz/GenesisTools.git");
        expect(round.pushes()[0]).toContain("origin " + round.head + ":refs/heads/pr-head");
        // the fake push moves no ref: move it as GitHub would, then the worker goes on
        Bun.spawnSync(["git", "-C", round.wt, "update-ref", "refs/remotes/origin/pr-head", round.head], {
            env: env.getProcessEnv(),
        });
        round.commit("src/a.ts", "export const a = 3;\n");
        const again = round.integrate();
        expect(again.code, again.out).toBe(0);
        expect(again.out).toContain("next round");
        expect(round.pushes()).toHaveLength(1);
    });

    test("a run again posts each reply and the summary once, and never resolves a person or a refusal", async () => {
        const viewer = author("alice", "User");
        const threads = [
            { id: "PRRT_bot", opener: author("some-linter"), resolved: false, replies: [] as string[] },
            { id: "PRRT_person", opener: author("bob", "User"), resolved: false, replies: [] as string[] },
            { id: "PRRT_refused", opener: author("some-linter"), resolved: false, replies: [] as string[] },
        ];
        const comments: Array<{ body: string; url: string; viewerDidAuthor: boolean }> = [];
        let drafts: Array<{ id: string; body: string }> = [];
        let resolveFails = true;
        const graphql = async <T>(query: string, variables: Record<string, unknown>): Promise<T> => {
            const ids = Object.keys(variables).filter((key) => /^threadId\d+$/.test(key));
            const each = (make: (key: string, index: number) => unknown) =>
                Object.fromEntries(ids.map((key, index) => ["a" + index, make(key, index)])) as T;

            if (query.includes("states: PENDING")) {
                return {
                    viewer,
                    repository: { pullRequest: { id: "PR", headRefOid: "abc", reviews: { nodes: [] } } },
                } as T;
            }

            if (query.includes("addPullRequestReview(")) {
                return { addPullRequestReview: { pullRequestReview: { id: "R" } } } as T;
            }

            if (query.includes("submitPullRequestReview")) {
                for (const draft of drafts) {
                    threads.find((thread) => thread.id === draft.id)?.replies.push(draft.body);
                }

                drafts = [];
                return { submitPullRequestReview: { pullRequestReview: { url: "review" } } } as T;
            }

            if (query.includes("replyToThreads")) {
                return each((key, index) => {
                    drafts.push({ id: String(variables[key]), body: String(variables["body" + index]) });
                    return { comment: { id: "C" + index, url: "u" } };
                });
            }

            if (query.includes("resolveThreads")) {
                if (resolveFails) {
                    throw new Error("GitHub is down");
                }

                return each((key) => {
                    const found = threads.find((thread) => thread.id === variables[key]);

                    if (found) {
                        found.resolved = true;
                    }

                    return { thread: { isResolved: true } };
                });
            }

            if (query.includes("roundThreads")) {
                const nodes = threads.map(({ id, opener, resolved, replies }) => {
                    const all = [
                        { author: opener, body: "finding", state: "SUBMITTED" },
                        ...replies.map((body) => ({ author: viewer, body, state: "SUBMITTED" })),
                    ];
                    return {
                        id,
                        isResolved: resolved,
                        path: "src/a.ts",
                        line: 1,
                        opener: { totalCount: all.length, nodes: [{ author: opener }] },
                        recent: {
                            pageInfo: { hasPreviousPage: false, startCursor: null },
                            nodes: all.map((comment, index) => ({ id: `${id}-${index}`, ...comment })),
                        },
                    };
                });
                return {
                    viewer,
                    repository: {
                        pullRequest: {
                            reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
                        },
                    },
                } as T;
            }

            if (query.includes("roundSummaries")) {
                const page = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: comments };
                return { repository: { pullRequest: { id: "PR", comments: page } } } as T;
            }

            if (query.includes("addRoundSummary")) {
                comments.push({ body: String(variables.body), url: "comment-url", viewerDidAuthor: true });
                return { addComment: { commentEdge: { node: { url: "comment-url" } } } } as T;
            }

            return { node: { comments: { totalCount: 0, nodes: [] } } } as T;
        };
        let ledger = {};
        const io = {
            client: { graphql },
            ledger: {
                read: () => ({ ...ledger }),
                write: async (entries: object) => {
                    ledger = { ...ledger, ...entries };
                },
            },
            now: () => 1_000_000,
            sleep: async () => {},
        };
        const record: { posted: string[]; summary?: string } = { posted: [] };
        const round = { pr: "1", round: 1, name: "1-r1", wt: "", record, save: () => {} };
        const replies = replyFile([
            item("PRRT_bot"),
            item("PRRT_person"),
            item("PRRT_refused", { verdict: "rejected", reply: "Not a bug" }),
        ]);
        const post = () =>
            postStep({
                run: { repo: "fixture/repo" },
                round: round as never,
                replies: replies as never,
                summary: "# Review fixes",
                phase: "final",
                io,
                log: () => {},
            });
        const first = await post().catch((error: unknown) => error);
        resolveFails = false;
        const second = await post();
        expect(first).toBeDefined();
        expect(second.failed).toBe(0);
        expect(comments).toHaveLength(1);
        expect(threads.map((thread) => thread.replies.length)).toEqual([1, 1, 1]);
        expect(threads.map((thread) => thread.resolved)).toEqual([true, false, false]);
    });

    test("the prefetch reads the run card's repository once, keeps every author and drops only our summaries and bot notices", () => {
        const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "babysit-prefetch-")));
        fs.writeFileSync(join(dir, "run.json"), SafeJSON.stringify({ repo: "fixture/selected", main: dir }));
        const by = (login: string, __typename = "User") => ({ __typename, login });
        const comments = [
            [by("fixture-human"), "human finding retained"],
            [by("fixture-lead"), "# Review fixes 2026-01-01 10:00 from a model\nour summary omitted"],
            [by("another-human"), "# Review fixes\nother summary retained"],
            [by("fixture-lead"), "our ordinary finding retained"],
            [
                by("coderabbitai", "Bot"),
                "<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\nrate notice omitted",
            ],
            [by("coderabbitai", "Bot"), "coderabbit finding retained"],
        ].map(([author, body], index) => ({ id: "C" + index, author, body, createdAt: "2026-01-01T00:00:00Z" }));
        const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
        const open = {
            id: "PRRT_selected",
            path: "src/a.ts",
            line: 7,
            isResolved: false,
            resolvedBy: null,
            opening: { nodes: [comments[0]] },
            latest: { nodes: [comments[0]], pageInfo: { hasPreviousPage: false } },
        };
        const answer = SafeJSON.stringify(
            {
                data: {
                    viewer: { login: "fixture-lead" },
                    repository: {
                        pullRequest: {
                            number: 1,
                            headRefOid: "abc",
                            reviewThreads: page([open]),
                            reviews: page([]),
                            comments: page(comments),
                            commits: { nodes: [] },
                            timelineItems: { nodes: [] },
                        },
                    },
                },
            },
            { strict: true }
        );
        const calls = join(dir, "calls.txt");
        const bin = join(dir, "bin");
        fs.mkdirSync(bin);
        fs.writeFileSync(
            join(bin, "gh"),
            [
                "#!" + process.execPath,
                "const line = process.argv.slice(2).join(' ');",
                "require('node:fs').appendFileSync(" + SafeJSON.stringify(calls) + ", 'call\\n');",
                "if (!line.includes('owner=fixture') || !line.includes('name=selected')) process.exit(1);",
                "process.stdout.write(" + SafeJSON.stringify(answer) + ");",
            ].join("\n"),
            { mode: 0o755 }
        );
        const result = Bun.spawnSync(
            [
                process.execPath,
                join(import.meta.dir, "fetch-threads.ts"),
                ...["--run", dir, "--wt", dir, "--pr", "1", "--round", "11"],
            ],
            {
                stdout: "pipe",
                stderr: "pipe",
                env: { ...env.getProcessEnv(), PATH: bin + ":" + env.getProcessEnv().PATH },
                timeout: 30_000,
            }
        );
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        const read = (name: string) => fs.readFileSync(join(dir, ".claude/work/babysit", "1-r11-" + name), "utf8");
        expect(read("threads.md")).toContain("Thread ID: PRRT_selected");
        const body = read("pr-comments.md");

        for (const text of ["human", "other summary", "our ordinary", "coderabbit"]) {
            expect(body).toContain(text);
        }

        for (const text of ["our summary omitted", "rate notice omitted"]) {
            expect(body).not.toContain(text);
        }

        expect(fs.readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1);
    });

    test("the fetched input carries every thread with its id and every comment, not our own summaries", () => {
        const bot = { login: "some-linter", bot: true };
        const input = reviewInput({
            number: 1,
            me: "alice",
            threads: [
                {
                    id: "PRRT_1",
                    path: "src/a.ts",
                    line: 3,
                    resolved: false,
                    comments: [
                        { author: bot, body: "first" },
                        { author: { login: "bob", bot: false }, body: "second" },
                    ],
                },
                { id: "PRRT_2", path: "src/b.ts", line: 1, resolved: true, comments: [] },
            ],
            reviews: [],
            comments: [
                { author: { login: "alice", bot: false }, body: "# Review fixes: round 1", at: "t1" },
                { author: { login: "bob", bot: false }, body: "please also rename it", at: "t2" },
            ],
        } as never);
        expect(input.open).toBe(1);
        expect(input.threads).toContain("Thread ID: PRRT_1");
        expect(input.threads).toContain("second");
        expect(input.threads).not.toContain("PRRT_2");
        expect(input.comments).toContain("please also rename it");
        expect(input.comments).not.toContain("Review fixes");
    });
});

describe("review brief and judge pack inputs", () => {
    test("the brief keeps each thread's finding and replies, and marks what it cuts", () => {
        const say = (login: string, body: string) => ({
            id: login,
            author: { login, bot: false },
            at: "2026-01-01T00:00:00Z",
            body,
        });
        const text = reviewBrief({
            pr: 498,
            title: "t",
            wt: "/w",
            base: "master",
            scratch: "/s",
            postMerge: false,
            swift: false,
            threads: [
                {
                    id: "PRRT_x",
                    path: "src/a.ts",
                    line: 7,
                    resolved: true,
                    comments: [
                        say("rabbit", "**Major**\n\n<details>\nfolded noise\n</details>\nThe lock is never released."),
                        say("alice", `Declined: the caller releases it. ${"x".repeat(400)}`),
                    ],
                },
            ],
        });
        expect(text).toContain("**Major** The lock is never released.");
        expect(text).toContain("  - reply by alice: Declined: the caller releases it.");
        expect(text).toContain("x [truncated]");
        expect(text).not.toContain("folded noise");
    });

    test("the judge pack shows the resolution of every parent merge in the range", () => {
        const dir = fs.mkdtempSync(join(tmpdir(), "babysit-two-merges-"));
        const git = (...args: string[]) => {
            const result = Bun.spawnSync(
                ["git", "-c", "core.hooksPath=/dev/null", "-c", "rerere.enabled=false", "-C", dir, ...args],
                { stdout: "pipe", stderr: "pipe", env: env.getProcessEnv() }
            );
            return { code: result.exitCode, out: result.stdout.toString().trim() };
        };
        const commit = (file: string, text: string) => {
            fs.writeFileSync(join(dir, file), text);
            git("add", "--", file);
            git("commit", "-qm", `change ${file}`);
        };
        git("init", "-q", "-b", "child");
        git("config", "user.name", "alice");
        git("config", "user.email", "alice@example.com");
        commit("one", "base\n");
        commit("two", "base\n");
        const start = git("rev-parse", "HEAD").out;
        git("branch", "parent");

        for (const file of ["one", "two"]) {
            commit(file, "child\n");
            git("checkout", "-q", "parent");
            commit(file, "parent\n");
            git("checkout", "-q", "child");
            expect(git("merge", "-q", "--no-edit", "parent").code).not.toBe(0);
            commit(file, `resolved-${file}\n`);
        }

        const run = (...args: string[]) =>
            Bun.spawnSync([process.execPath, join(import.meta.dir, "judge-pack.ts"), "--wt", dir, ...args], {
                stdout: "pipe",
                stderr: "pipe",
                env: env.getProcessEnv(),
            });
        const pack = run("--range", `${start}..HEAD`).stdout.toString();
        expect(pack).toContain("+resolved-one");
        expect(pack).toContain("+resolved-two");

        const replies = join(dir, "replies.json");
        fs.writeFileSync(replies, "null");
        const bad = run("--range", "HEAD..HEAD", "--replies", replies);
        expect(bad.exitCode).toBe(2);
        expect(bad.stderr.toString()).toContain('an "items" array of objects');
    });
});
