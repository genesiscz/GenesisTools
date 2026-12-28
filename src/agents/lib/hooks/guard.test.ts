import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { compactedInTail } from "@genesiscz/utils/agent-sessions/readers/session-compaction";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { defaultRmConfig, saveRmConfig } from "@genesiscz/utils/rm/config";
import { detectShellViolations, SHELL_RULES } from "@genesiscz/utils/shell/rules";
import { DEFAULT_HOOKS_CONFIG, type HooksConfig, lastConfigProblems, loadHooksConfig } from "./config";
import { recentBashCommands } from "./corpus";
import { type DetectFailure, expandRulePath, guardRules, loadCustomRules, loadRuleSet } from "./custom-rules";
import { type EvaluateOptions, evaluateCommand, evaluateGuard, guardCommand } from "./guard";
import { recordGuardVerdict } from "./guard-metrics";
import { inspectViolation, shellSplitsWords, zshenvSplitsWords } from "./inspect";
import { repoRoot } from "./install";
import { matchesGlob, resolveOutcome } from "./outcome";
import { HARNESS_HOOK_FACTS, type HookPayload } from "./payload";
import { MAX_COPY_BYTES, MAX_COPY_FILES, revertCopiesRoot } from "./revert-copies";
import { checkRuleExamples, replayCorpus } from "./rules-check";
import { applyRuleSelection, applySetting, ruleEnabled, setRuleSelection } from "./set-config";
import { MAIN_LOOP, recordGuardShown } from "./state";
import { BUILT_IN_RULES } from "./tool-rules";

/** The two most common misread rules as blocks, as a config can set them: they ship as warns. */
const MISREADS_BLOCK: HooksConfig = {
    ...DEFAULT_HOOKS_CONFIG,
    guard: {
        ...DEFAULT_HOOKS_CONFIG.guard,
        default: { "stderr-discarded-then-counted": "block", "exit-code-after-pipeline": "block" },
        models: {},
    },
};

describe("resolveOutcome", () => {
    const longCommand = Array.from({ length: 35 }, (_, index) => `echo line ${index}`).join("\n");

    it("downgrades a long misread block to a warn", () => {
        const result = resolveOutcome({
            ruleId: "exit-code-after-pipeline",
            ruleSeverity: "block",
            kind: "misread",
            harness: "claude",
            model: "claude-opus-5",
            command: longCommand,
            config: MISREADS_BLOCK.guard,
        });

        expect(result.outcome).toBe("warn");
        expect(result.trace.at(-1)?.[0]).toBe("long misread downgrade");
    });

    it("never downgrades a destructive rule, however long the command", () => {
        const result = resolveOutcome({
            ruleId: "git-checkout-overwrites-file",
            ruleSeverity: "block",
            kind: "destructive",
            harness: "claude",
            model: "claude-opus-5",
            command: longCommand,
            config: DEFAULT_HOOKS_CONFIG.guard,
        });

        expect(result.outcome).toBe("block");
    });

    it("lets a harness override win over the rule default", () => {
        const result = resolveOutcome({
            ruleId: "zsh-glob-qualifier",
            ruleSeverity: "block",
            kind: "misread",
            harness: "codex",
            model: "gpt-5",
            command: "ls *(N)",
            config: DEFAULT_HOOKS_CONFIG.guard,
        });

        expect(result.outcome).toBe("allow");
    });

    it("applies every matching model pattern in order, so a later one wins for the rules it names", () => {
        const outcomeFor = (model: string, ruleId: string) =>
            resolveOutcome({
                ruleId,
                ruleSeverity: "warn",
                kind: "misread",
                harness: "claude",
                model,
                command: "x",
                config: {
                    ...DEFAULT_HOOKS_CONFIG.guard,
                    models: {
                        ...DEFAULT_HOOKS_CONFIG.guard.models,
                        "claude-opus-5-6": { "pipestatus-under-zsh": "warn" },
                    },
                },
            }).outcome;

        expect(outcomeFor("claude-opus-5-6", "stderr-discarded-then-counted")).toBe("allow");
        expect(outcomeFor("claude-opus-5-6", "exit-code-after-pipeline")).toBe("allow");
        expect(outcomeFor("claude-opus-5-6", "pipestatus-under-zsh")).toBe("warn");
        expect(outcomeFor("claude-sonnet-5-6", "stderr-discarded-then-counted")).toBe("warn");
        expect(outcomeFor("claude-sonnet-5-6", "pipestatus-under-zsh")).toBe("allow");
        expect(outcomeFor("gpt-6.3-astra", "exit-code-after-pipeline")).toBe("warn");
        expect(outcomeFor("", "stderr-discarded-then-counted")).toBe("warn");
    });

    it("matches a model glob", () => {
        expect(matchesGlob("claude-opus-5", "claude-*")).toBe(true);
        expect(matchesGlob("gpt-5", "claude-*")).toBe(false);
    });
});

describe("evaluateGuard", () => {
    function payload(overrides: Partial<HookPayload> = {}): HookPayload {
        return {
            event: "PreToolUse",
            tool: "Bash",
            cwd: "/repo",
            command: "git status --porcelain",
            model: "claude-opus-5",
            harness: "claude",
            caller: "claude",
            nativeDiffFiles: [],
            raw: {},
            ...overrides,
        };
    }

    it("blocks a destructive command and explains why", () => {
        const verdict = evaluateGuard(payload({ command: "git checkout -- src/app.ts" }), DEFAULT_HOOKS_CONFIG);

        expect(verdict?.outcome).toBe("block");
        expect(verdict?.message).toContain("git-checkout-overwrites-file");
        expect(verdict?.message.startsWith("Blocked:")).toBe(true);
    });

    it("hands the payload's cwd to the rules, so a rule that reads the project sees the right folder", () => {
        const root = mkdtempSync(join(tmpdir(), "guard-cwd-"));

        try {
            const app = join(root, "app");
            mkdirSync(app);
            writeFileSync(
                join(app, "Package.swift"),
                'let package = Package(name: "App", dependencies: [.package(path: "../kit")])\n'
            );

            const inPackage = evaluateGuard(payload({ command: "swift test", cwd: app }), DEFAULT_HOOKS_CONFIG);

            expect(inPackage?.outcome).toBe("block");
            expect(inPackage?.message).toContain("swiftpm-stale-plan");
            expect(evaluateGuard(payload({ command: "swift test", cwd: root }), DEFAULT_HOOKS_CONFIG)).toBeNull();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("still returns a verdict for a context rule past its session cap, so the hook can count it", () => {
        const verdict = evaluateGuard(payload({ command: "a | b; echo $pipestatus[3]", sessionId: undefined }), {
            ...DEFAULT_HOOKS_CONFIG,
            guard: { ...DEFAULT_HOOKS_CONFIG.guard, contextCapPerSession: 0 },
        });

        expect(verdict?.outcome).toBe("allow");
        expect(verdict?.violations.map((violation) => violation.ruleId)).toContain("pipestatus-index-mismatch");
        expect(verdict?.message).toBe("");
    });

    it("judges a subagent by its own model, not by the main session's", () => {
        const project = mkdtempSync(join(tmpdir(), "guard-model-"));
        const lead = join(project, "s-1.jsonl");
        const row = (model: string) => `${SafeJSON.stringify({ type: "assistant", message: { model } })}\n`;

        try {
            mkdirSync(join(project, "s-1", "subagents"), { recursive: true });
            writeFileSync(lead, row("claude-opus-5-6"));
            writeFileSync(join(project, "s-1", "subagents", "agent-a7.jsonl"), row("claude-sonnet-5-6"));

            const call = { command: "find logs 2>/dev/null | wc -l", model: "", transcriptPath: lead };

            expect(evaluateGuard(payload(call), DEFAULT_HOOKS_CONFIG)).toBeNull();
            expect(evaluateGuard(payload({ ...call, agentId: "a7" }), DEFAULT_HOOKS_CONFIG)?.outcome).toBe("warn");
        } finally {
            rmSync(project, { recursive: true, force: true });
        }
    });

    it("a subagent whose transcript names no model yet keeps its notes, whatever settings.json names", async () => {
        const home = mkdtempSync(join(tmpdir(), "guard-first-call-"));
        const lead = join(home, "s-1.jsonl");
        const call = { command: "find logs 2>/dev/null | wc -l", model: "", transcriptPath: lead };

        try {
            mkdirSync(join(home, "s-1", "subagents"), { recursive: true });
            writeFileSync(join(home, "settings.json"), SafeJSON.stringify({ model: "opus" }));
            writeFileSync(join(home, "s-1", "subagents", "agent-a7.jsonl"), "");
            writeFileSync(lead, "");

            await env.testing.withOverrides({ CLAUDE_CONFIG_DIR: home }, () => {
                expect(evaluateGuard(payload(call), DEFAULT_HOOKS_CONFIG)).toBeNull();
                expect(evaluateGuard(payload({ ...call, agentId: "a7" }), DEFAULT_HOOKS_CONFIG)?.outcome).toBe("warn");
            });
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("asks for the model only when a rule fired", () => {
        let asked = 0;
        const model = () => {
            asked += 1;
            return "claude-opus-5-6";
        };

        evaluateCommand("git status --short", DEFAULT_HOOKS_CONFIG, { model });
        expect(asked).toBe(0);
        evaluateCommand("find logs 2>/dev/null | wc -l", DEFAULT_HOOKS_CONFIG, { model });
        expect(asked).toBe(1);
    });

    it("passes a clean command", () => {
        expect(evaluateGuard(payload(), DEFAULT_HOOKS_CONFIG)).toBeNull();
    });

    it("says nothing for a tool that is not a shell", () => {
        expect(evaluateGuard(payload({ tool: "Edit", command: "git checkout -- x" }), DEFAULT_HOOKS_CONFIG)).toBeNull();
    });

    it("reads the commands that a replace call runs, and says nothing about its edits", () => {
        const replace = (toolInput: Record<string, unknown>) =>
            evaluateGuard(
                payload({ tool: "mcp__genesis-tools__genesis_replace", command: "fable-replace a.ts", toolInput }),
                DEFAULT_HOOKS_CONFIG
            );
        const blocked = "git checkout -- src/app.ts";

        for (const input of [
            { verify: blocked },
            { temporarily: blocked },
            { temporarily: { command: blocked, expect: "fail" } },
            { prove: { test: blocked, without: ["a.ts"] } },
        ]) {
            const verdict = replace({ cwd: "/repo", ...input });
            expect(verdict?.outcome).toBe("block");
            expect(verdict?.message).toContain("git-checkout-overwrites-file");
        }

        expect(replace({ cwd: "/repo", verify: "bun run test a.test.ts" })).toBeNull();
        expect(replace({ cwd: "/repo", edits: [{ file: "a.sh", append: blocked }] })).toBeNull();
    });

    it("accepts the shell tool under codex and grok, not just Bash", () => {
        expect(
            evaluateGuard(payload({ tool: "shell", command: "git checkout -- x" }), DEFAULT_HOOKS_CONFIG)
        ).not.toBeNull();
        expect(
            evaluateGuard(payload({ tool: "run_terminal_command", command: "git checkout -- x" }), DEFAULT_HOOKS_CONFIG)
        ).not.toBeNull();
    });

    it("ignores an event that is not PreToolUse", () => {
        expect(
            evaluateGuard(payload({ event: "PostToolUse", command: "git checkout -- x" }), DEFAULT_HOOKS_CONFIG)
        ).toBeNull();
    });

    it("demotes a misread block on a long command and says so in the heading", () => {
        const long = `${Array.from({ length: 34 }, (_, index) => `echo line ${index}`).join("\n")}\ntsgo | tail -5; echo $?`;
        const verdict = evaluateGuard(payload({ command: long }), MISREADS_BLOCK);

        expect(verdict?.outcome).toBe("warn");
        expect(verdict?.demoted).toContain("exit-code-after-pipeline");
        expect(verdict?.message).toContain("It was NOT blocked only because it is 35 lines long");
    });

    it("never demotes a destructive rule on a long command", () => {
        const long = `${Array.from({ length: 34 }, (_, index) => `echo line ${index}`).join("\n")}\ngit checkout -- x`;
        const verdict = evaluateGuard(payload({ command: long }), DEFAULT_HOOKS_CONFIG);

        expect(verdict?.outcome).toBe("block");
        expect(verdict?.demoted).toEqual([]);
    });

    it("goes quiet on a context rule once the session cap is reached", () => {
        const command = "a | b; echo $pipestatus[3]";
        const first = evaluateCommand(command, DEFAULT_HOOKS_CONFIG, { contextCounts: {} });
        const capped = evaluateCommand(command, DEFAULT_HOOKS_CONFIG, {
            contextCounts: { "pipestatus-index-mismatch": 3 },
        });

        expect(first.outcome).toBe("context");
        expect(first.shownContextRules).toContain("pipestatus-index-mismatch");
        expect(capped.outcome).toBe("allow");
        expect(capped.message).toBe("");
    });

    it("lets a harness override silence the zsh glob rule for codex", () => {
        expect(evaluateGuard(payload({ command: "ls *(N)", harness: "codex" }), DEFAULT_HOOKS_CONFIG)).toBeNull();
        expect(evaluateGuard(payload({ command: "ls *(N)", harness: "claude" }), DEFAULT_HOOKS_CONFIG)?.outcome).toBe(
            "block"
        );
    });
});

describe("a revert of files, with a look at the files", () => {
    const home = mkdtempSync(join(tmpdir(), "guard-revert-home-"));
    const repo = join(mkdtempSync(join(tmpdir(), "guard-revert-")), "shop");
    const RULE = "git-checkout-overwrites-file";

    function git(...args: string[]): string {
        const run = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=a", "-c", "user.email=a@example.com", ...args], {
            env: process.env,
        });

        if (run.exitCode !== 0) {
            throw new Error(run.stderr.toString());
        }

        return run.stdout.toString();
    }

    const saved = env.testing.snapshot();

    beforeAll(() => {
        env.testing.set("GENESIS_TOOLS_HOME", home);
        mkdirSync(join(repo, "src"), { recursive: true });
        git("init", "-q");
        writeFileSync(join(repo, "a.ts"), "committed a\n");
        writeFileSync(join(repo, "src/b.ts"), "committed b\n");
        writeFileSync(join(repo, ".gitignore"), "*.local\n");
        git("add", ".");
        git("commit", "-q", "-m", "one");
    });

    beforeEach(() => {
        git("reset", "-q", "--hard");
        git("clean", "-qfdx");
        rmSync(join(home, ".genesis-tools"), { recursive: true, force: true });
    });

    afterAll(() => {
        env.testing.restore(saved);
        rmSync(home, { recursive: true, force: true });
        rmSync(join(repo, ".."), { recursive: true, force: true });
    });

    const guard = (command: string, options: Partial<EvaluateOptions> = {}, config = DEFAULT_HOOKS_CONFIG) =>
        guardCommand(command, { ...config, shadow: false }, { cwd: repo, ...options });
    const copies = () => (existsSync(revertCopiesRoot()) ? readdirSync(revertCopiesRoot()) : []);

    it("says nothing when the files have no uncommitted change, whatever else is dirty", () => {
        writeFileSync(join(repo, "a.ts"), "work\n");

        for (const command of [
            "git checkout -- src/b.ts",
            "git checkout HEAD -- src",
            "git restore src/b.ts",
            "git show HEAD:src/b.ts > src/b.ts",
        ]) {
            expect([command, guard(command).violations]).toEqual([command, []]);
        }

        expect(copies()).toEqual([]);
    });

    it("copies a changed file aside, lets the command run and names the copy", () => {
        writeFileSync(join(repo, "a.ts"), "work\n");
        const verdict = guard("git checkout -- a.ts src/b.ts");

        expect(verdict.outcome).toBe("context");
        expect(verdict.message).toContain("[context] this overwrites uncommitted work; the hook copied it aside first");
        expect(verdict.message).toContain(`here: ${verdict.copiedTo}/ holds shop/a.ts\n`);
        expect(verdict.message).not.toContain("corrected");
        expect(readFileSync(join(verdict.copiedTo ?? "", "shop/a.ts"), "utf8")).toBe("work\n");
        expect(existsSync(join(verdict.copiedTo ?? "", "shop/src/b.ts"))).toBe(false);
        // The guard only copies: the file itself is the command's to change.
        expect(readFileSync(join(repo, "a.ts"), "utf8")).toBe("work\n");
    });

    it("copies a conflicted file, which the restack loop of 2026-12-23 was blocked on 1,497 times", () => {
        git("checkout", "-q", "-b", "side");
        writeFileSync(join(repo, "a.ts"), "side\n");
        git("commit", "-qam", "side");
        git("checkout", "-q", "-");
        writeFileSync(join(repo, "a.ts"), "main\n");
        git("commit", "-qam", "main");
        expect(() => git("merge", "side")).toThrow();

        const verdict = guard("git checkout side -- a.ts");

        expect(verdict.outcome).toBe("context");
        expect(readFileSync(join(verdict.copiedTo ?? "", "shop/a.ts"), "utf8")).toContain("<<<<<<<");
        git("merge", "--abort");
    });

    it("keeps the staged version too when the revert replaces the index", () => {
        writeFileSync(join(repo, "a.ts"), "staged\n");
        git("add", "a.ts");
        writeFileSync(join(repo, "a.ts"), "working\n");
        const both = guard("git checkout HEAD -- a.ts");

        expect(readFileSync(join(both.copiedTo ?? "", "shop/a.ts"), "utf8")).toBe("working\n");
        expect(readFileSync(join(both.copiedTo ?? "", "shop.staged/a.ts"), "utf8")).toBe("staged\n");
        expect(both.message).toContain("shop.staged/a.ts");

        // A revert from the index leaves the staged version where it is.
        const one = guard("git checkout -- a.ts");
        expect(readdirSync(one.copiedTo ?? "")).toEqual(["shop"]);

        // Staged and not changed since: the index still holds it, so a checkout from the index loses nothing.
        writeFileSync(join(repo, "a.ts"), "staged\n");
        expect(guard("git checkout -- a.ts").violations).toEqual([]);
        expect(guard("git checkout HEAD -- a.ts").copiedTo).toBeDefined();
    });

    it("counts untracked and ignored files only for a revert from a commit, which can overwrite them", () => {
        writeFileSync(join(repo, "new.ts"), "new\n");
        writeFileSync(join(repo, "env.local"), "secret\n");

        expect(guard("git checkout -- .").violations).toEqual([]);
        expect(guard("git checkout HEAD~0 -- new.ts").message).toContain("shop/new.ts");
        expect(guard("git checkout HEAD~0 -- env.local").message).toContain("shop/env.local");
    });

    it("copies every changed file of the repository when only the shell knows the path", () => {
        writeFileSync(join(repo, "a.ts"), "work a\n");
        writeFileSync(join(repo, "src/b.ts"), "work b\n");
        const verdict = guard("for f in a.ts; do git show HEAD:$f > $f; done", { cwd: join(repo, "src") });

        expect(verdict.message).toContain("holds shop/a.ts, shop/src/b.ts");
    });

    it("names the copy each time, past the quiet minutes and the session cap", () => {
        writeFileSync(join(repo, "a.ts"), "work\n");
        const verdict = guard("git checkout -- a.ts", {
            seenRecently: () => true,
            explainedEarlier: () => true,
            contextCounts: { [RULE]: 50 },
        });

        expect(verdict.outcome).toBe("context");
        expect(verdict.quieted).toEqual([]);
        expect(verdict.message).toContain(verdict.copiedTo ?? "missing");
    });

    it("stays a block above the limits, outside a repository, and when the copy fails", () => {
        for (let n = 0; n <= MAX_COPY_FILES; n++) {
            writeFileSync(join(repo, `src/n${n}.ts`), "x");
        }

        const many = guard("git checkout HEAD~0 -- src");
        expect(many.outcome).toBe("block");
        expect(many.message).toContain(`${MAX_COPY_FILES + 1} changed files`);

        const outside = guard("git checkout -- a.ts", { cwd: home });
        expect(outside.outcome).toBe("block");
        expect(outside.message).toContain("git status failed");

        writeFileSync(join(repo, "a.ts"), "work\n");
        mkdirSync(join(home, ".genesis-tools/agents"), { recursive: true });
        writeFileSync(join(home, ".genesis-tools/agents/revert-copies"), "a file where the folder must go");
        const failed = guard("git checkout -- a.ts");
        expect(failed.outcome).toBe("block");
        expect(failed.copiedTo).toBeUndefined();
        expect(failed.message).toContain("could not copy the changed files aside");
        expect(failed.message).toContain("git stash push");
    });

    it("copies nothing for a command another rule blocks, a rule set to allow, or a shadowed guard", () => {
        writeFileSync(join(repo, "a.ts"), "work\n");
        const set = (outcome: "allow" | "block"): HooksConfig => ({
            ...DEFAULT_HOOKS_CONFIG,
            guard: { ...DEFAULT_HOOKS_CONFIG.guard, default: { [RULE]: outcome } },
        });

        expect(guard("git checkout -- a.ts; rg -rn foo").outcome).toBe("block");
        expect(guard("git checkout -- a.ts", {}, set("allow")).outcome).toBe("allow");
        expect(guard("git checkout -- a.ts", {}, set("block")).outcome).toBe("block");
        guardCommand("git checkout -- a.ts", { ...DEFAULT_HOOKS_CONFIG, shadow: true }, { cwd: repo });
        expect(copies()).toEqual([]);
    });

    it("only looks in a diagnostic, and removes copies older than their days at the next save", () => {
        writeFileSync(join(repo, "a.ts"), "work\n");
        const [found] = detectShellViolations("git checkout -- a.ts", BUILT_IN_RULES, { cwd: repo });
        expect(inspectViolation(found, "claude", "git checkout -- a.ts")?.plan?.work).toHaveLength(1);
        expect(copies()).toEqual([]);
        // An expired copy goes to the `tools rm` trash, which this home keeps inside itself.
        const trashRoot = join(home, "GenesisTools", "trash");
        saveRmConfig({ ...defaultRmConfig(), trashRoot });

        const root = join(home, ".genesis-tools/agents/revert-copies");
        mkdirSync(join(root, "2026-01-01T000000-abcdef"), { recursive: true });
        mkdirSync(join(root, "keep-me"));
        const verdict = guard("git checkout -- a.ts");
        expect(copies().sort()).toEqual([basename(verdict.copiedTo ?? ""), "keep-me"].sort());
        expect(readdirSync(trashRoot).length).toBeGreaterThan(0);
    });

    it("shows a failed copy also when the rule is only a note and the session heard enough", () => {
        writeFileSync(join(repo, "a.ts"), "work\n");
        mkdirSync(join(home, ".genesis-tools/agents"), { recursive: true });
        writeFileSync(join(home, ".genesis-tools/agents/revert-copies"), "a file where the folder must go");
        const config: HooksConfig = {
            ...DEFAULT_HOOKS_CONFIG,
            guard: { ...DEFAULT_HOOKS_CONFIG.guard, default: { [RULE]: "context" } },
        };
        const verdict = guard(
            "git checkout -- a.ts",
            { seenRecently: () => true, contextCounts: { [RULE]: 50 } },
            config
        );

        expect(verdict.message).toContain("could not copy the changed files aside");
    });

    it("copies an ignored file the commit holds under a folder or behind a path only the shell knows", () => {
        mkdirSync(join(repo, "assets"));
        writeFileSync(join(repo, "assets/local.txt"), "tracked\n");
        git("add", "-f", "assets/local.txt");
        git("commit", "-qm", "assets");
        git("tag", "with-assets");
        git("rm", "-q", "--cached", "assets/local.txt");
        writeFileSync(join(repo, ".gitignore"), "assets/local.txt\n");
        git("add", ".gitignore");
        git("commit", "-qm", "ignore");
        writeFileSync(join(repo, "assets/local.txt"), "only here\n");

        for (const command of ["git checkout with-assets -- assets", "git checkout with-assets -- $WHAT"]) {
            const verdict = guard(command);
            expect([command, verdict.outcome]).toEqual([command, "context"]);
            expect(readFileSync(join(verdict.copiedTo ?? "", "shop/assets/local.txt"), "utf8")).toBe("only here\n");
        }

        // A folder the commit changes nothing in stays free.
        expect(guard("git checkout with-assets -- src").violations).toEqual([]);
        // An unknown commit can take only an ignored file, so it blocks where one is and nowhere else.
        writeFileSync(join(repo, ".git/info/exclude"), ".DS_Store\n");
        writeFileSync(join(repo, "src/.DS_Store"), "finder\n");
        expect(guard("git checkout $REF -- src").violations).toEqual([]);
        expect(guard("git checkout $REF -- assets").outcome).toBe("block");
        expect(guard("git checkout $REF -- $WHAT").message).toContain("assets/ is ignored");
    });

    it("counts the staged version toward the size limit", () => {
        writeFileSync(join(repo, "a.ts"), new Uint8Array(MAX_COPY_BYTES + 1));
        git("add", "a.ts");
        writeFileSync(join(repo, "a.ts"), "x");

        const verdict = guard("git checkout HEAD -- a.ts");

        expect(verdict.outcome).toBe("block");
        expect(verdict.message).toContain("more than the hook copies aside");
        // The staged version stays in the index, so the small working copy alone is copied.
        expect(guard("git checkout -- a.ts").outcome).toBe("context");
    });

    it("looks where git -C really goes through a symlink, and at a name with an apostrophe", () => {
        mkdirSync(join(home, "outer"));
        symlinkSync(join(repo, "src"), join(home, "outer/jump"));

        // Nothing changed yet, so the same command is free.
        expect(guard(`git -C ${join(home, "outer")}/jump/.. checkout -- a.ts`).violations).toEqual([]);
        writeFileSync(join(repo, "a.ts"), "work\n");
        const through = guard(`git -C ${join(home, "outer")}/jump/.. checkout -- a.ts`);
        expect(readFileSync(join(through.copiedTo ?? "", "shop/a.ts"), "utf8")).toBe("work\n");

        writeFileSync(join(repo, "it's.ts"), "committed\n");
        git("add", "it's.ts");
        git("commit", "-qm", "apostrophe");
        expect(guard('git checkout -- "it\'s.ts"').violations).toEqual([]);
        writeFileSync(join(repo, "it's.ts"), "mine\n");
        expect(guard('git checkout -- "it\'s.ts"').message).toContain("shop/it's.ts");
    });
});

describe("zsh-word-split follows the user's ~/.zshenv", () => {
    const block = (condition: string) => `export A=1\nif ${condition}; then\n  setopt shwordsplit 2>/dev/null\nfi\n`;
    const agents = block('[[ -n "${CLAUDECODE}" || -n "${CODEX_SHELL}" ]]');

    it("reads the option for the harness whose variable the condition tests", () => {
        expect(zshenvSplitsWords(agents, HARNESS_HOOK_FACTS.claude.shellMarkers)).toBe(true);
        expect(zshenvSplitsWords(agents, HARNESS_HOOK_FACTS.codex.shellMarkers)).toBe(true);
        expect(zshenvSplitsWords(agents, HARNESS_HOOK_FACTS.grok.shellMarkers)).toBe(false);
        expect(zshenvSplitsWords("setopt SH_WORD_SPLIT", [])).toBe(true);
    });

    it("does not count a comment, another option, a negated test, an else branch or a closed block", () => {
        for (const text of [
            "# setopt shwordsplit",
            "setopt nullglob # shwordsplit",
            "unsetopt shwordsplit",
            block('[[ -z "$CLAUDECODE" ]]'),
            block('[[ -n "$CLAUDECODE" && -f "$HOME/.enable-agent-splitting" ]]'),
            "setopt shwordsplit\nunsetopt shwordsplit",
            `${agents}setopt no_sh_word_split\n`,
            `${agents}[[ -o interactive ]] && unsetopt shwordsplit\n`,
            block("[[ -o interactive ]]"),
            'if [[ -n "$CLAUDECODE" ]]; then\n  :\nelse\n  setopt shwordsplit\nfi',
        ]) {
            expect([text, zshenvSplitsWords(text, ["CLAUDECODE"])]).toEqual([text, false]);
        }
    });

    it("keeps the option through a change the harness never runs, and takes a later enable", () => {
        for (const text of [
            `${agents}if [[ -z "$CLAUDECODE" ]]; then\n  unsetopt shwordsplit\nfi\n`,
            "unsetopt shwordsplit\nsetopt shwordsplit",
            block('[[ -n "$CLAUDECODE" && -n "${CLAUDECODE:-}" ]]'),
        ]) {
            expect([text, zshenvSplitsWords(text, ["CLAUDECODE"])]).toEqual([text, true]);
        }
    });

    it("stays on for a command that turns the option off itself", () => {
        const folder = mkdtempSync(join(tmpdir(), "guard-zshenv-"));
        const list = "files=$(ls); for f in $files; do wc -l $f; done";
        const saved = env.testing.snapshot();

        try {
            writeFileSync(join(folder, ".zshenv"), agents);
            env.testing.set("HOME", folder);
            const inspected = (command: string) => {
                const [found] = detectShellViolations(command, BUILT_IN_RULES);
                return inspectViolation(found, "claude", command);
            };

            expect(inspected(list)).toBeNull();
            expect(inspected(`echo "unsetopt shwordsplit"; ${list}`)).toBeNull();
            expect(inspected(`unsetopt shwordsplit; ${list}`)?.violation.ruleId).toBe("zsh-word-split");
        } finally {
            env.testing.restore(saved);
            rmSync(folder, { recursive: true, force: true });
        }
    });

    it("a missing file leaves the rule on", () => {
        const folder = mkdtempSync(join(tmpdir(), "guard-zshenv-"));

        try {
            expect(shellSplitsWords("claude", folder)).toBe(false);
            writeFileSync(join(folder, ".zshenv"), agents);
            expect(shellSplitsWords("claude", folder)).toBe(true);
            expect(shellSplitsWords("grok", folder)).toBe(false);
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    });
});

describe("hooks rules test", () => {
    it("says that the per-model outcomes are skipped without --model", () => {
        const run = (...extra: string[]) => {
            const script = join(repoRoot(), "src/agents/index.ts");
            const child = Bun.spawnSync(["bun", script, "hooks", "rules", "test", "rg -rn foo", ...extra], {
                env: process.env,
            });
            return child.stdout.toString() + child.stderr.toString();
        };

        expect(run()).toContain("model overrides skipped; pass --model <id>");
        expect(run("--model", "claude-sonnet-5-6")).not.toContain("model overrides skipped");
    });
});

describe("the guard explains a rule once per loop", () => {
    const COMMAND = "ls ~/Downloads/*.har 2>/dev/null | wc -l";
    const EXPLAINED_AT = Date.parse("2026-11-11T10:00:00.000Z");

    function fixture(): { dir: string; transcript: string } {
        const dir = mkdtempSync(join(tmpdir(), "guard-explained-"));
        const transcript = join(dir, "session.jsonl");
        writeFileSync(transcript, `${SafeJSON.stringify({ type: "user", timestamp: "2026-11-11T09:00:00.000Z" })}\n`);
        return { dir, transcript };
    }

    function payload(sessionId: string, transcript: string, agentId?: string): HookPayload {
        return {
            event: "PreToolUse",
            tool: "Bash",
            cwd: "/repo",
            command: COMMAND,
            model: "claude-opus-5",
            harness: "claude",
            caller: "claude",
            sessionId,
            transcriptPath: transcript,
            ...(agentId ? { agentId } : {}),
            nativeDiffFiles: [],
            raw: {},
        };
    }

    it("renders a repeat compact and lists only first-time rules to record; the user still reads it all", () => {
        const first = evaluateCommand(COMMAND, MISREADS_BLOCK);
        const repeat = evaluateCommand(COMMAND, MISREADS_BLOCK, { explainedEarlier: () => true });

        expect(first.explainedRules).toEqual(["stderr-discarded-then-counted"]);
        expect(first.message).toContain("wrong:");
        expect(repeat.explainedRules).toEqual([]);
        expect(repeat.message).toContain("(explained earlier in this session)");
        expect(repeat.message).toContain("why: stderr is discarded");
        expect(repeat.message).not.toContain("wrong:");
        expect(repeat.message.startsWith("Blocked:")).toBe(true);
        expect(repeat.userMessage).toBe(first.userMessage);
        expect(repeat.userMessage).toContain("wrong:");
    });

    it("the user's text carries only the corrected part of a long command, never the whole command again", () => {
        const body = Array.from({ length: 240 }, (_, index) => `HEREDOC-LINE-${index}`).join("\n");
        const long = `cat > /tmp/out.txt <<'EOF'\n${body}\nEOF\nmake build 2>&1 | tail -20; echo "exit=\${PIPESTATUS[0]}"`;
        const verdict = evaluateCommand(long, MISREADS_BLOCK);

        expect(verdict.tags).toContain("pipestatus-under-zsh");
        expect(verdict.userMessage).toContain("corrected part (the rest stays as you wrote it):");
        expect(verdict.userMessage).toContain("pipestatus[1]");
        expect(verdict.userMessage).not.toContain("HEREDOC-LINE-120");
        expect(verdict.userMessage).not.toContain("your command, corrected:");
        // Still every rule in full for the person, on a repeat too.
        expect(verdict.userMessage).toContain("wrong:");
        expect(verdict.userMessage.length).toBeLessThan(2_500);
    });

    it("is compact on the second firing in a loop, long in another loop, and long again after a compaction", async () => {
        const { dir, transcript } = fixture();
        const sessionId = "sess-explained-loop";

        try {
            await env.testing.withOverrides({ GENESIS_TOOLS_HOME: dir }, () =>
                explainOncePerLoop(sessionId, transcript)
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    async function explainOncePerLoop(sessionId: string, transcript: string): Promise<void> {
        {
            const first = evaluateGuard(payload(sessionId, transcript), MISREADS_BLOCK);
            expect(first?.message).toContain("wrong:");

            await recordGuardShown(sessionId, {
                contextRules: [],
                loop: MAIN_LOOP,
                explainedRules: first?.explainedRules ?? [],
                seenRules: first?.seenRules ?? [],
                at: EXPLAINED_AT,
            });

            expect(evaluateGuard(payload(sessionId, transcript), MISREADS_BLOCK)?.message).toContain(
                "(explained earlier in this session)"
            );
            expect(evaluateGuard(payload(sessionId, transcript, "agent-7"), MISREADS_BLOCK)?.message).toContain(
                "wrong:"
            );

            writeFileSync(
                transcript,
                `${SafeJSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: "2026-11-11T10:05:00.000Z" })}\n`,
                { flag: "a" }
            );

            const after = evaluateGuard(payload(sessionId, transcript), MISREADS_BLOCK);
            expect(after?.message).toContain("wrong:");
            expect(after?.explainedRules).toEqual(["stderr-discarded-then-counted"]);
        }
    }

    const LONG_WARN = `${Array.from({ length: 34 }, (_, index) => `echo line ${index}`).join("\n")}\ntsgo | tail -5; echo $?`;

    it("reads the transcript's tail once for all the familiar rules of one command", async () => {
        const { dir, transcript } = fixture();
        const sessionId = "sess-one-scan";
        const both = { ...payload(sessionId, transcript), command: `${COMMAND}\n${LONG_WARN}` };
        const scans = spyOn(HARNESS_HOOK_FACTS.claude, "compactedSince");

        try {
            await env.testing.withOverrides({ GENESIS_TOOLS_HOME: dir }, async () => {
                const shown = { contextRules: [], loop: MAIN_LOOP, seenRules: [] };
                await recordGuardShown(sessionId, {
                    ...shown,
                    explainedRules: ["stderr-discarded-then-counted"],
                    at: EXPLAINED_AT,
                });
                await recordGuardShown(sessionId, {
                    ...shown,
                    explainedRules: ["exit-code-after-pipeline"],
                    at: EXPLAINED_AT + 60_000,
                });

                scans.mockClear();
                const familiar = evaluateGuard(both, MISREADS_BLOCK);
                expect(familiar?.explainedRules).toEqual([]);
                expect(scans).toHaveBeenCalledTimes(1);

                writeFileSync(
                    transcript,
                    `${SafeJSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: "2026-11-11T10:05:00.000Z" })}\n`,
                    { flag: "a" }
                );
                scans.mockClear();
                const after = evaluateGuard(both, MISREADS_BLOCK);
                expect(after?.explainedRules).toEqual(["stderr-discarded-then-counted", "exit-code-after-pipeline"]);
                expect(scans.mock.calls.length).toBeLessThanOrEqual(2);
            });
        } finally {
            scans.mockRestore();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("leaves out a warn the loop saw within quietMinutes, but never a block", () => {
        const quiet = evaluateCommand(LONG_WARN, MISREADS_BLOCK, { seenRecently: () => true });
        const block = evaluateCommand(COMMAND, MISREADS_BLOCK, { seenRecently: () => true });

        expect(quiet.outcome).toBe("allow");
        expect(quiet.quieted).toEqual(["exit-code-after-pipeline"]);
        expect(quiet.message).toBe("");
        expect(block.outcome).toBe("block");
        expect(block.seenRules).toEqual(["stderr-discarded-then-counted"]);
    });

    it("is quiet for the same loop inside the window, and speaks again after it or in another loop", async () => {
        const { dir, transcript } = fixture();
        const sessionId = "sess-quiet-window";
        const warnPayload = (agentId?: string): HookPayload => ({
            ...payload(sessionId, transcript, agentId),
            command: LONG_WARN,
        });

        try {
            await env.testing.withOverrides({ GENESIS_TOOLS_HOME: dir }, async () => {
                const first = evaluateGuard(warnPayload(), MISREADS_BLOCK);
                expect(first?.outcome).toBe("warn");

                const shown = { contextRules: [], loop: MAIN_LOOP, explainedRules: first?.explainedRules ?? [] };
                await recordGuardShown(sessionId, { ...shown, seenRules: first?.seenRules ?? [], at: Date.now() });

                const repeat = evaluateGuard(warnPayload(), MISREADS_BLOCK);
                expect(repeat?.outcome).toBe("allow");
                expect(repeat?.quieted).toEqual(["exit-code-after-pipeline"]);
                expect(evaluateGuard(warnPayload("agent-7"), MISREADS_BLOCK)?.outcome).toBe("warn");

                const off = { ...MISREADS_BLOCK, guard: { ...MISREADS_BLOCK.guard, quietMinutes: 0 } };
                expect(evaluateGuard(warnPayload(), off)?.outcome).toBe("warn");

                await recordGuardShown(sessionId, { ...shown, seenRules: [], at: Date.now() });
                await recordGuardShown(sessionId, {
                    ...shown,
                    explainedRules: [],
                    seenRules: ["exit-code-after-pipeline"],
                    at: Date.now() - 11 * 60_000,
                });
                expect(evaluateGuard(warnPayload(), MISREADS_BLOCK)?.outcome).toBe("warn");
            });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("records one guard.verdict event per rule, with the shown message's tokens and 0 for a quiet one", () => {
        const events: Array<{ value: number; dims: Record<string, unknown> }> = [];
        const recorder = {
            record: (_project: string, _metric: string, value: number, dims?: Record<string, unknown>) => {
                events.push({ value, dims: dims ?? {} });
            },
            flush: () => {},
        };
        const live = { ...MISREADS_BLOCK, shadow: false };
        const base = payload("sess-metrics", "/nonexistent.jsonl");
        const block = evaluateCommand(COMMAND, MISREADS_BLOCK);
        const quiet = evaluateCommand(LONG_WARN, MISREADS_BLOCK, { seenRecently: () => true });

        recordGuardVerdict({ payload: base, verdict: block, config: live, recorder });
        recordGuardVerdict({
            payload: { ...base, agentId: "agent-3" },
            verdict: quiet,
            config: live,
            recorder,
        });
        recordGuardVerdict({
            payload: base,
            verdict: block,
            config: { ...live, guard: { ...live.guard, metrics: false } },
            recorder,
        });

        expect(events).toHaveLength(2);
        expect(events[0]?.value).toBe(Math.ceil(block.message.length / 4));
        expect(events[0]?.dims).toMatchObject({
            rule: "stderr-discarded-then-counted",
            outcome: "block",
            delivery: "block",
            form: "full",
            agent: MAIN_LOOP,
            harness: "claude",
        });
        expect(events[1]).toEqual({
            value: 0,
            dims: expect.objectContaining({ rule: "exit-code-after-pipeline", delivery: "quiet", agent: "agent-3" }),
        });
    });

    it("splits a message's tokens over its rules in whole numbers that add up to the message", () => {
        const values: number[] = [];
        const recorder = {
            record: (_project: string, _metric: string, value: number) => {
                values.push(value);
            },
            flush: () => {},
        };
        const block = evaluateCommand(COMMAND, MISREADS_BLOCK);
        const first = block.violations[0];

        if (!first) {
            throw new Error("the fixture command fires no rule");
        }

        const rules = ["rule-a", "rule-b", "rule-c"];
        const three = {
            ...block,
            violations: rules.map((ruleId) => ({ ...first, ruleId })),
            seenRules: rules,
            explainedRules: rules,
        };

        // 400 characters are 100 tokens, 401 are 101: neither splits evenly over three rules.
        for (const length of [400, 401]) {
            values.length = 0;
            recordGuardVerdict({
                payload: payload("sess-split", "/nonexistent.jsonl"),
                verdict: { ...three, message: "x".repeat(length) },
                config: { ...MISREADS_BLOCK, shadow: false },
                recorder,
            });

            expect(values).toHaveLength(3);
            expect(values.reduce((sum, value) => sum + value, 0)).toBe(Math.ceil(length / 4));
            expect(Math.max(...values) - Math.min(...values)).toBeLessThanOrEqual(1);
        }
    });

    it("reads a compaction from each harness's own rows, and calls an unreadable tail compacted", () => {
        const { dir, transcript } = fixture();

        try {
            const since = EXPLAINED_AT;
            expect(HARNESS_HOOK_FACTS.claude.compactedSince(transcript, since)).toBe(false);
            expect(HARNESS_HOOK_FACTS.claude.compactedSince(join(dir, "missing.jsonl"), since)).toBe(true);

            const rollout = join(dir, "rollout-2026-11-11.jsonl");
            writeFileSync(
                rollout,
                [
                    SafeJSON.stringify({ type: "session_meta", timestamp: "2026-11-11T09:00:00.000Z" }),
                    SafeJSON.stringify({ type: "compacted", timestamp: "2026-11-11T09:30:00.000Z" }),
                    "",
                ].join("\n")
            );
            expect(HARNESS_HOOK_FACTS.codex.compactedSince(rollout, since)).toBe(false);
            writeFileSync(
                rollout,
                `${SafeJSON.stringify({ type: "event_msg", payload: { type: "context_compacted" }, timestamp: "2026-11-11T10:01:00.000Z" })}\n`,
                { flag: "a" }
            );
            expect(HARNESS_HOOK_FACTS.codex.compactedSince(rollout, since)).toBe(true);

            // A tail that starts after `since` cannot say what happened before it: unknown reads as compacted.
            const dialect = { needle: "compacted", parse: () => ({ at: since + 1, compaction: false }) };
            expect(compactedInTail(rollout, since, dialect, 40)).toBe(true);
            expect(HARNESS_HOOK_FACTS.grok.compactedSince(transcript, since)).toBe(true);

            // Grok: a compaction count of 0 in signals.json proves none happened; any other count is a maybe.
            const grokDir = join(dir, "grok-session");
            mkdirSync(grokDir);
            const chat = join(grokDir, "chat_history.jsonl");
            writeFileSync(chat, "");
            writeFileSync(join(grokDir, "signals.json"), SafeJSON.stringify({ turnCount: 3, compactionCount: 0 }));
            expect(HARNESS_HOOK_FACTS.grok.compactedSince(chat, since)).toBe(false);
            writeFileSync(join(grokDir, "signals.json"), SafeJSON.stringify({ turnCount: 9, compactionCount: 1 }));
            expect(HARNESS_HOOK_FACTS.grok.compactedSince(chat, since)).toBe(true);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

/** A self-contained rule module: fixtures live under /tmp, where `@genesiscz/utils` does not resolve. */
function ruleModule(rules: string): string {
    return `export const rules = [${rules}];\n`;
}

function fixtureRule(id: string, needle: string, extra = ""): string {
    return `{ id: "${id}", kind: "destructive", severity: "block", title: "fixture rule ${id}", why: "fixture", wrong: "${needle} now", right: "echo fine", detect(scan) { const at = scan.command.indexOf("${needle}"); return at === -1 ? null : { matched: "${needle}", index: at }; }${extra} }`;
}

function rulesDir(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), "gt-custom-rules-"));

    for (const [name, body] of Object.entries(files)) {
        writeFileSync(join(dir, name), body);
    }

    return dir;
}

function withCustomRules(paths: string[]): typeof DEFAULT_HOOKS_CONFIG {
    return { ...DEFAULT_HOOKS_CONFIG, guard: { ...DEFAULT_HOOKS_CONFIG.guard, customRules: paths } };
}

describe("guard.customRules in the config", () => {
    const stored = (value: unknown): string => {
        const path = join(mkdtempSync(join(tmpdir(), "gt-cfg-custom-")), "hooks.json");

        writeFileSync(path, SafeJSON.stringify(value));
        return path;
    };

    it("ships empty, so nothing is imported until a path is configured", () => {
        expect(DEFAULT_HOOKS_CONFIG.guard.customRules).toEqual([]);
    });

    it("keeps a list of paths and drops blank entries", () => {
        expect(loadHooksConfig(stored({ guard: { customRules: ["~/rules", " "] } })).guard.customRules).toEqual([
            "~/rules",
        ]);
    });

    it("a value that is not a list of strings falls back and is reported", () => {
        const config = loadHooksConfig(stored({ guard: { customRules: "~/rules" } }));

        expect(config.guard.customRules).toEqual([]);
        expect(lastConfigProblems().some((problem) => problem.startsWith("guard.customRules"))).toBe(true);
    });

    it("config set guard.customRules takes a comma list, and an empty value clears it", () => {
        const set = applySetting(DEFAULT_HOOKS_CONFIG, "guard.customRules", "~/a, /b/rules.ts");

        expect(set.guard.customRules).toEqual(["~/a", "/b/rules.ts"]);
        expect(applySetting(set, "guard.customRules", "").guard.customRules).toEqual([]);
    });

    it("expands ~ and resolves a relative path against the home folder", () => {
        expect(expandRulePath("~/rules")).toBe(join(homedirOf(), "rules"));
        expect(expandRulePath("rules")).toBe(join(homedirOf(), "rules"));
        expect(expandRulePath("/abs/rules")).toBe("/abs/rules");
    });
});

function homedirOf(): string {
    return expandRulePath("~");
}

describe("loadCustomRules", () => {
    it("loads every module of a folder in name order and skips tests, _drafts and dotfiles", async () => {
        const dir = rulesDir({
            "b.ts": ruleModule(fixtureRule("fixture-b", "zzb")),
            "a.ts": `export default [${fixtureRule("fixture-a", "zza")}];\n`,
            "a.test.ts": "throw new Error('a test file must never be imported');\n",
            "_draft.ts": "throw new Error('a draft must never be imported');\n",
            ".hidden.ts": "throw new Error('a dotfile must never be imported');\n",
            "notes.md": "# not a module\n",
        });
        const custom = await loadCustomRules([dir]);

        expect(custom.rules.map((rule) => rule.id)).toEqual(["fixture-a", "fixture-b"]);
        expect(custom.modules.map((module) => [module.status, module.ruleIds])).toEqual([
            ["loaded", ["fixture-a"]],
            ["loaded", ["fixture-b"]],
        ]);
        expect(custom.missing).toEqual([]);
    });

    it("a module that throws, exports no array or never finishes is failed with the reason, and the rest still load", async () => {
        const dir = rulesDir({
            "good.ts": ruleModule(fixtureRule("fixture-good", "zzg")),
            "throws.ts": "throw new Error('boom at import');\n",
            "shape.ts": "export const rules = { not: 'an array' };\n",
            "hangs.ts": "await new Promise(() => {});\nexport const rules = [];\n",
        });
        const custom = await loadCustomRules([dir], { timeoutMs: 300 });
        const byName = Object.fromEntries(custom.modules.map((module) => [module.file.split("/").pop(), module]));

        expect(custom.rules.map((rule) => rule.id)).toEqual(["fixture-good"]);
        expect(byName["throws.ts"]).toMatchObject({ status: "failed", reason: "boom at import" });
        expect(byName["shape.ts"]?.reason).toContain("no `rules` array");
        expect(byName["hangs.ts"]?.reason).toContain("did not finish within 300 ms");
    });

    it("refuses an invalid rule and an id that is already taken, and names why", async () => {
        const dir = rulesDir({
            "a.ts": ruleModule(
                [
                    fixtureRule("Bad_Id", "zz1"),
                    `{ id: "no-detect", kind: "misread", severity: "block", title: "t", why: "w", wrong: "x", right: "y" }`,
                    `{ id: "bad-severity", kind: "misread", severity: "deny", title: "t", why: "w", wrong: "x", right: "y", detect() { return null; } }`,
                    fixtureRule("find-from-root", "zz2"),
                    fixtureRule("fixture-dup", "zz3"),
                ].join(", ")
            ),
            "b.ts": ruleModule(fixtureRule("fixture-dup", "zz4")),
        });
        const custom = await loadCustomRules([dir]);
        const refused = custom.modules.flatMap((module) => module.refused);

        expect(custom.rules.map((rule) => rule.id)).toEqual(["fixture-dup"]);
        expect(refused).toEqual([
            { id: "Bad_Id", reason: "id must be a kebab-case string" },
            { id: "no-detect", reason: "detect must be a function" },
            { id: "bad-severity", reason: "severity must be one of block, context, warn" },
            { id: "find-from-root", reason: "the id is already used by a built-in rule" },
            { id: "fixture-dup", reason: `the id is already used by ${join(dir, "a.ts")}` },
        ]);
    });

    it("names a configured path that holds nothing loadable", async () => {
        const dir = rulesDir({ "notes.md": "x" });
        const custom = await loadCustomRules([join(dir, "missing"), join(dir, "notes.md")]);

        expect(custom.missing.map((entry) => entry.reason)).toEqual([
            expect.stringContaining("cannot read it"),
            "not a .ts, .mts, .js or .mjs file",
        ]);
    });

    it("a rule whose detect throws or returns garbage is skipped for that command and reported", async () => {
        const dir = rulesDir({
            "a.ts": ruleModule(
                [
                    `{ id: "fixture-throws", kind: "misread", severity: "block", title: "t", why: "w", wrong: "x", right: "y", detect() { throw new Error("detect boom"); } }`,
                    `{ id: "fixture-garbage", kind: "misread", severity: "block", title: "t", why: "w", wrong: "x", right: "y", detect() { return "yes"; } }`,
                ].join(", ")
            ),
        });
        const failures: DetectFailure[] = [];
        const { rules } = await guardRules(withCustomRules([dir]), {
            onDetectError: (failure) => failures.push(failure),
        });
        const verdict = evaluateCommand("git checkout -- a.ts", DEFAULT_HOOKS_CONFIG, { rules });

        expect(verdict.tags).toEqual(["git-checkout-overwrites-file"]);
        expect(failures.map((failure) => [failure.ruleId, (failure.err as Error).message])).toEqual([
            ["fixture-throws", "detect boom"],
            ["fixture-garbage", "detect returned a value that is not a ShellMatch"],
        ]);
    });
});

describe("the guard runs custom rules beside the built-in ones", () => {
    function payload(command: string): HookPayload {
        return {
            event: "PreToolUse",
            tool: "Bash",
            cwd: "/repo",
            command,
            model: "",
            harness: "claude",
            caller: "claude",
            nativeDiffFiles: [],
            raw: {},
        };
    }

    it("imports nothing and returns the built-in registry while no custom rule is configured", async () => {
        const { rules, custom } = await guardRules(DEFAULT_HOOKS_CONFIG);

        expect(rules).toBe(BUILT_IN_RULES);
        expect(custom).toBeNull();
    });

    it("the rule set the hooks pass runs the GenesisTools rm rules, which the shared default lacks", async () => {
        const { rules } = await guardRules(DEFAULT_HOOKS_CONFIG);

        expect(evaluateGuard(payload("rm -rf build"), DEFAULT_HOOKS_CONFIG, rules)?.message).toContain(
            "rule rm-use-tools-rm"
        );
        expect(evaluateGuard(payload("tools rm approve k7m2qd"), DEFAULT_HOOKS_CONFIG, rules)?.message).toContain(
            "rule rm-user-verbs"
        );
        expect(evaluateGuard(payload("rm -rf build"), DEFAULT_HOOKS_CONFIG)).toBeNull();
    });

    it("a custom rule blocks, and `guard.default` switches it off like a built-in one", async () => {
        const dir = rulesDir({ "a.ts": ruleModule(fixtureRule("fixture-stop", "zzstop")) });
        const config = withCustomRules([dir]);
        const { rules } = await guardRules(config);

        expect(evaluateGuard(payload("echo zzstop"), config, rules)?.outcome).toBe("block");
        expect(evaluateGuard(payload("echo zzstop"), config, rules)?.message).toContain("rule fixture-stop");

        const off = { ...config, guard: { ...config.guard, default: { "fixture-stop": "allow" as const } } };

        expect(evaluateGuard(payload("echo zzstop"), off, rules)).toBeNull();
        // The negative control: without the custom rules the same command passes.
        expect(evaluateGuard(payload("echo zzstop"), config)).toBeNull();
    });

    it("loadRuleSet names each rule's source, and loads custom rules even while the guard is off", async () => {
        const dir = rulesDir({ "a.ts": ruleModule(fixtureRule("fixture-src", "zzsrc")) });
        const config = withCustomRules([dir]);
        const set = await loadRuleSet({ ...config, guard: { ...config.guard, enabled: false } });

        expect(set.sources.get("fixture-src")).toBe(join(dir, "a.ts"));
        expect(set.sources.get("find-from-root")).toBe("built-in");
        expect((await guardRules({ ...config, guard: { ...config.guard, enabled: false } })).custom).toBeNull();
    });

    it("config set rules.<id> accepts a custom id only when the caller passes the loaded ids", () => {
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "rules.fixture-x", "warn")).toThrow("no such rule");

        const next = applySetting(DEFAULT_HOOKS_CONFIG, "rules.fixture-x", "warn", {
            ruleIds: new Set(["fixture-x"]),
        });

        expect(next.guard.default["fixture-x"]).toBe("warn");
    });
});

describe("the rule picker's selection", () => {
    const ids = { ruleIds: new Set(["rule-a", "rule-b", "rule-c"]) };

    it("off is allow; on removes the allow and keeps any other outcome", () => {
        const config = {
            ...DEFAULT_HOOKS_CONFIG,
            guard: {
                ...DEFAULT_HOOKS_CONFIG.guard,
                default: { "rule-a": "allow" as const, "rule-b": "warn" as const },
            },
        };
        const result = applyRuleSelection(config, { enable: ["rule-a", "rule-b"], disable: ["rule-c"] }, ids);

        expect(result.config.guard.default).toEqual({ "rule-b": "warn", "rule-c": "allow" });
        expect(result.enabled).toEqual(["rule-a"]);
        expect(result.disabled).toEqual(["rule-c"]);
        expect(ruleEnabled(result.config, "rule-c")).toBe(false);
        expect(ruleEnabled(result.config, "rule-b")).toBe(true);
        // Pure: the input is untouched.
        expect(config.guard.default).toEqual({ "rule-a": "allow", "rule-b": "warn" });
    });

    it("refuses an unknown id and an id in both lists", () => {
        expect(() => applyRuleSelection(DEFAULT_HOOKS_CONFIG, { enable: ["nope"], disable: [] }, ids)).toThrow(
            "no such rule: nope"
        );
        expect(() =>
            applyRuleSelection(DEFAULT_HOOKS_CONFIG, { enable: ["rule-a"], disable: ["rule-a"] }, ids)
        ).toThrow("enabled and disabled at once");
    });

    it("writes the hooks file only with write, and only when something changed", () => {
        const path = join(mkdtempSync(join(tmpdir(), "gt-picker-")), "hooks.json");

        writeFileSync(path, SafeJSON.stringify({ shadow: false }));

        expect(setRuleSelection({ enable: [], disable: ["rule-a"] }, { write: false, path, ...ids }).written).toBe(
            false
        );
        expect(loadHooksConfig(path).guard.default).toEqual({});
        expect(setRuleSelection({ enable: [], disable: ["rule-a"] }, { write: true, path, ...ids }).written).toBe(true);
        expect(loadHooksConfig(path).guard.default).toEqual({ "rule-a": "allow" });
        expect(loadHooksConfig(path).shadow).toBe(false);
        expect(setRuleSelection({ enable: [], disable: ["rule-a"] }, { write: true, path, ...ids }).written).toBe(
            false
        );
    });
});

describe("rules check", () => {
    it("every built-in rule passes its own examples", () => {
        const failed = checkRuleExamples(BUILT_IN_RULES, { cwd: repoRoot() }).filter((check) => !check.ok);

        expect(failed).toEqual([]);
    });

    it("a rule whose wrong example does not fire, or whose right one does, fails", async () => {
        const dir = rulesDir({
            "a.ts": ruleModule(
                [
                    fixtureRule("fixture-ok", "zzok"),
                    `{ id: "fixture-silent", kind: "misread", severity: "block", title: "t", why: "w", wrong: "echo nothing", right: "echo zzsilent", detect(scan) { const at = scan.command.indexOf("zzsilent"); return at === -1 ? null : { matched: "zzsilent", index: at }; } }`,
                ].join(", ")
            ),
        });
        const custom = await loadCustomRules([dir]);
        const checks = checkRuleExamples(custom.rules);

        expect(checks.map((check) => [check.ruleId, check.ok])).toEqual([
            ["fixture-ok", true],
            ["fixture-silent", false],
        ]);
    });

    it("replays a corpus: counts per rule and a few first-line samples", () => {
        const report = replayCorpus(
            ["git checkout -- a.ts", "ls", "git checkout -- b.ts\necho second line"],
            SHELL_RULES,
            {
                samples: 1,
            }
        );
        const row = report.rows.find((candidate) => candidate.ruleId === "git-checkout-overwrites-file");

        expect(report.commands).toBe(3);
        expect(row).toEqual({ ruleId: "git-checkout-overwrites-file", fired: 2, samples: ["git checkout -- a.ts"] });
        expect(report.rows.find((candidate) => candidate.ruleId === "find-from-root")?.fired).toBe(0);
    });

    it("reads the newest unique Bash commands from transcripts, newest first", () => {
        const root = mkdtempSync(join(tmpdir(), "gt-corpus-"));
        const line = (command: string): string =>
            SafeJSON.stringify({
                message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] },
            });

        mkdirSync(join(root, "project"));
        writeFileSync(join(root, "project", "old.jsonl"), [line("echo old-1"), line("echo old-2")].join("\n"));
        writeFileSync(
            join(root, "project", "new.jsonl"),
            [line("echo new-1"), line("echo new-2"), line("echo new-1")].join("\n")
        );
        utimesSync(join(root, "project", "old.jsonl"), new Date(1_000_000), new Date(1_000_000));

        expect(recentBashCommands(3, root)).toEqual(["echo new-1", "echo new-2", "echo old-2"]);
    });
});
