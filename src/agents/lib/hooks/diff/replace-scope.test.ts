import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedGitEnv } from "@genesiscz/utils/git/test-repo";
import { SafeJSON } from "@genesiscz/utils/json";
import { persistentFixture } from "@genesiscz/utils/test/persistent-fixture";
import { DEFAULT_HOOKS_CONFIG } from "../config";
import { type HookPayload, replaceToolScope } from "../payload";
import { capturePre, captureStart, preStatus } from "./capture";
import { type CapturedEdit, runDiffPost } from "./run";

/**
 * The narrow snapshot of a genesis_replace call: the hooks copy the files its input names and read no git status,
 * yet draw the same diff and write the same change-log and touches rows as the whole-repository snapshot did. A call
 * with `verify` keeps that old path, so the two arms run the SAME engine edit and only the hook input differs.
 */
const SCRIPTS = join(
    import.meta.dir,
    "..",
    "..",
    "..",
    "..",
    "..",
    "plugins",
    "genesis-tools",
    "skills",
    "fable-replace",
    "scripts"
);
const BIN = join(import.meta.dir, "..", "..", "..", "bin");

interface Arm {
    home: string;
    repo: string;
    session: string;
    env: Record<string, string>;
    gitLog: string;
}

interface Outcome {
    message: string;
    rows: string[];
    touches: string[];
    preGit: string[];
    postGit: string[];
}

/** A `git` that records its arguments, then runs the real one. Kept on disk: macOS checks a new executable once. */
function gitShim(): string {
    const real = Bun.which("git") ?? "/usr/bin/git";
    const script = `#!/bin/sh\necho "$*" >> "$GIT_SHIM_LOG"\nexec ${real} "$@"\n`;
    return persistentFixture("git", `git-shim:${script}`, (path) => {
        writeFileSync(path, script);
        chmodSync(path, 0o755);
    });
}

function git(cwd: string, args: string[]): void {
    const run = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: isolatedGitEnv() });

    if (run.status !== 0) {
        throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    }
}

function arm({
    label,
    isGit,
    seed,
    diff = {},
}: {
    label: string;
    isGit: boolean;
    seed: (repo: string) => void;
    diff?: Record<string, unknown>;
}): Arm {
    const home = realpathSync(mkdtempSync(join(tmpdir(), `gt-scope-${label}-`)));
    const repo = join(home, "work dir");
    mkdirSync(repo);
    mkdirSync(join(home, "tmp"));
    mkdirSync(join(home, ".genesis-tools", "agents"), { recursive: true });
    // A new config runs the hooks in shadow, which prints nothing.
    writeFileSync(join(home, ".genesis-tools", "agents", "hooks.json"), SafeJSON.stringify({ shadow: false, diff }));
    seed(repo);

    if (isGit) {
        git(repo, ["init", "-q"]);
        git(repo, ["config", "user.email", "probe@local"]);
        git(repo, ["config", "user.name", "probe"]);
        git(repo, ["config", "core.autocrlf", "false"]);
        git(repo, ["add", "-A"]);
        git(repo, ["commit", "-qm", "seed", "--allow-empty"]);
    }

    const gitLog = join(home, "git.log");
    const session = `gt-scope-${label}`;
    const env: Record<string, string> = {
        ...(isolatedGitEnv() as Record<string, string>),
        GENESIS_TOOLS_HOME: home,
        FABLE_REPLACE_HOME: home,
        FABLE_REPLACE_SESSION: session,
        CLAUDE_CODE_SESSION_ID: session,
        TMPDIR: join(home, "tmp"),
        CLAUDE_CONFIG_DIR: join(home, "claude"),
        GIT_SHIM_LOG: gitLog,
        PATH: `${join(gitShim(), "..")}:${process.env.PATH ?? ""}`,
    };
    // A test process writes no change log; the hook processes must behave as the installed ones do.
    delete env.NODE_ENV;
    delete env.GENESIS_TOOLS_TEST_RUNTIME;

    return { home, repo, session, env, gitLog };
}

function gitCalls(log: string): string[] {
    if (!existsSync(log)) {
        return [];
    }

    const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
    unlinkSync(log);
    return lines;
}

function run(current: Arm, entry: string, args: string[], stdin: string): string {
    const child = spawnSync(process.execPath, [entry, ...args], {
        cwd: current.repo,
        env: current.env,
        input: stdin,
        encoding: "utf8",
    });

    if (child.status !== 0) {
        throw new Error(`${entry} exited ${child.status}: ${child.stderr}\n${child.stdout}`);
    }

    return child.stdout;
}

/** One whole MCP call: the pre hook, the real engine, the post hook. `hookInput` is what the two hooks are told. */
function call({
    current,
    engine,
    stdin,
    hookInput,
}: {
    current: Arm;
    engine: string[];
    stdin: string;
    hookInput: Record<string, unknown>;
}): Outcome {
    const payload = (event: string, extra: Record<string, unknown> = {}) =>
        SafeJSON.stringify({
            hook_event_name: event,
            tool_name: "mcp__genesis-tools__genesis_replace",
            tool_input: hookInput,
            cwd: current.repo,
            session_id: current.session,
            tool_use_id: "toolu_1",
            ...extra,
        });

    gitCalls(current.gitLog);
    run(current, join(BIN, "hook-pre.ts"), [], payload("PreToolUse"));
    const preGit = gitCalls(current.gitLog);
    const report = run(current, join(SCRIPTS, "cli.ts"), [...engine, "--cwd", current.repo, "--json"], stdin);
    gitCalls(current.gitLog);
    const shown = run(current, join(BIN, "hook-diff-post.ts"), [], payload("PostToolUse", { tool_response: report }));
    const postGit = gitCalls(current.gitLog);
    const logFile = join(current.home, ".genesis-tools", "agents", current.session, "changes.jsonl");
    const touchesFile = join(current.env.TMPDIR ?? "", "GenesisTools", "ai", "hooks", "touches.log");
    const plain = (text: string) => text.replaceAll(current.repo, "R").replaceAll(current.home, "H");

    return {
        message: shown
            ? plain(Bun.stripANSI((SafeJSON.parse(shown) as { systemMessage?: string }).systemMessage ?? ""))
            : "",
        rows: existsSync(logFile)
            ? readFileSync(logFile, "utf8")
                  .split("\n")
                  .filter(Boolean)
                  .map((line) => SafeJSON.parse(line) as Record<string, unknown>)
                  .map((row) =>
                      plain(`${row.path}|${row.beforeOid}|${row.afterOid}|${row.source}|${row.tool}|${row.cwd}`)
                  )
                  .sort()
            : [],
        touches: existsSync(touchesFile)
            ? readFileSync(touchesFile, "utf8")
                  .split("\n")
                  .filter(Boolean)
                  .map((line) => {
                      const [, , , kind, path] = line.split("\t");
                      return plain(`${kind}|${path}`);
                  })
                  .sort()
            : [],
        preGit,
        postGit,
    };
}

/** The git subcommands that read the whole repository: what a narrow call must never run. */
const statusReads = (calls: string[]) => calls.filter((line) => /(^| )(status|ls-files)( |$)/.test(line));

const seed = (repo: string) => {
    writeFileSync(join(repo, "clean.ts"), "one\ntwo\nthree\n");
    writeFileSync(join(repo, "dirty.ts"), "one\ntwo\nthree\n");
    writeFileSync(join(repo, "gone.ts"), "doomed line\n");
    writeFileSync(join(repo, "bom.txt"), "\uFEFFalpha\r\nbeta");
    writeFileSync(join(repo, "žlutý kůň.ts"), "kůň\n");
    writeFileSync(join(repo, "empty.txt"), "");
    writeFileSync(join(repo, "other.ts"), "untouched\n");
};

/** An uncommitted edit of a named file and one of an unnamed file, made after the commit. */
const dirty = (repo: string) => {
    writeFileSync(join(repo, "dirty.ts"), "one\ntwo\nthree\nearlier\n");
    writeFileSync(join(repo, "other.ts"), "someone else\n");
};

const EDITS = [
    { file: "clean.ts", ops: [{ find: "two", replace: "TWO-clean" }] },
    { file: "dirty.ts", ops: [{ find: "one", replace: "ONE-dirty" }] },
    { file: "gone.ts", delete: true },
    { file: "made.ts", createWith: 'export const made = "brand new";\n' },
    { file: "bom.txt", ops: [{ find: "alpha", replace: "ALPHA-bom" }] },
    { file: "žlutý kůň.ts", ops: [{ find: "kůň", replace: "kůň-changed" }] },
    {
        file: "empty.txt",
        ops: [{ kind: "rewrite", content: "filled\n", expectSha256: new Bun.CryptoHasher("sha256").digest("hex") }],
    },
];

function both({ isGit, edits, extra }: { isGit: boolean; edits: unknown[]; extra?: (repo: string) => void }) {
    const make = (label: string, hook: Record<string, unknown>) => {
        const current = arm({ label, isGit, seed });
        extra?.(current.repo);
        const out = call({
            current,
            engine: ["--edits", "-"],
            stdin: SafeJSON.stringify(edits),
            hookInput: { cwd: current.repo, edits, ...hook },
        });
        return { ...out, current };
    };

    return { narrow: make("narrow", {}), full: make("full", { verify: "true" }) };
}

describe("replaceToolScope: which genesis_replace inputs name every file they write", () => {
    const cwd = "/repo";

    test("edits, flat items and renameModule are narrow", () => {
        expect(replaceToolScope({ cwd, edits: [{ file: "a.ts", renameTo: "b.ts" }] }, "s")?.files).toEqual([
            "/repo/a.ts",
            "/repo/b.ts",
        ]);
        expect(replaceToolScope({ cwd, file: "a.ts", find: "x", replace: "y" }, "s")?.files).toEqual(["/repo/a.ts"]);
        expect(replaceToolScope({ cwd, file: "a.ts", imports: [{ from: "./b", names: ["b"] }] }, "s")?.files).toEqual([
            "/repo/a.ts",
        ]);
        expect(
            replaceToolScope(
                { cwd, renameModule: { file: "src/Foo.ts", symbol: "Foo", to: "Bar", roots: ["src"] } },
                "s"
            )
        ).toEqual({ cwd, files: ["/repo/src/Foo.ts", "/repo/src/Bar.ts"], renameModule: true });
        expect(
            replaceToolScope({ cwd, edits: [{ file: "/abs/a.ts" }], check: "fast", sessionId: "s" }, "s")?.files
        ).toEqual(["/abs/a.ts"]);
    });

    test("anything that can write a file the input does not name keeps the whole snapshot", () => {
        const edits = [{ file: "a.ts" }];

        for (const input of [
            { cwd, spec: "@@ a.ts" },
            { cwd, specFile: "/tmp/x" },
            { cwd, editsFile: "/tmp/x" },
            { cwd, renameModuleFile: "/tmp/x" },
            { cwd, edits, verify: "true" },
            { cwd, edits, check: "full" },
            { cwd, edits, temporarily: { run: "true" } },
            { cwd, prove: { test: "x" } },
            { cwd, undo: "abc" },
            { cwd, conflicts: true },
            { cwd, resolve: {} },
            { cwd, edits, somethingNew: 1 },
            { cwd, edits, sessionId: "another-session" },
            { cwd, edits: [{ ops: [] }] },
            { cwd, edits: [{ move: { from: "a.ts", symbol: "x" }, to: "b.ts" }] },
            { cwd, move: { from: "a.ts", symbol: "x" }, to: "b.ts" },
            { cwd, edits: [] },
            { cwd, edits: "a.ts" },
            { cwd: "relative", edits },
            { edits },
        ]) {
            expect([input, replaceToolScope(input, "s")]).toEqual([input, null]);
        }

        expect(replaceToolScope(undefined, "s")).toBeNull();
    });
});

describe("a narrow genesis_replace call through the real hooks", () => {
    test("reads no git status and draws the same diff and rows as the whole snapshot", () => {
        const { narrow, full } = both({ isGit: true, edits: EDITS, extra: dirty });

        expect(statusReads(narrow.preGit)).toEqual([]);
        expect(statusReads(narrow.postGit)).toEqual([]);
        expect(statusReads(full.postGit).length).toBeGreaterThan(0);
        expect(narrow.rows.length).toBe(EDITS.length);
        // `other.ts` is another writer's edit, made just before the call: the whole snapshot logged it (its mtime
        // falls in the second the command started), the narrow one does not.
        const named = (rows: string[]) => rows.filter((row) => !row.includes("other.ts"));
        expect(narrow.rows).toEqual(named(full.rows));
        expect(narrow.rows.filter((row) => row.includes("other.ts"))).toEqual([]);
        // The same files, each one "named": the whole snapshot called a non-ASCII name "runner", because git quotes it.
        const paths = (rows: string[]) => rows.map((row) => row.slice(row.indexOf("|") + 1)).sort();
        expect(paths(narrow.touches)).toEqual(paths(named(full.touches)));
        expect(narrow.touches.filter((row) => !row.startsWith("named|"))).toEqual([]);

        for (const marker of [
            "TWO-clean",
            "ONE-dirty",
            "doomed line",
            "brand new",
            "ALPHA-bom",
            "kůň-changed",
            "filled",
        ]) {
            expect(narrow.message).toContain(marker);
        }

        expect(narrow.message).toContain("Deleted");
        expect(narrow.message).toContain("Added");
        // The dirty file's before state is the uncommitted one, so the earlier line is no part of this diff.
        expect(narrow.message).not.toContain("+ earlier");
        expect(narrow.message).not.toContain("someone else");
        expect(readFileSync(join(narrow.current.repo, "bom.txt"), "utf8")).toBe("\uFEFFALPHA-bom\r\nbeta");
    }, 120_000);

    test("works in a folder that is no git repository", () => {
        const { narrow } = both({ isGit: false, edits: [EDITS[0], EDITS[3]] });

        expect(statusReads([...narrow.preGit, ...narrow.postGit])).toEqual([]);
        expect(narrow.message).toContain("TWO-clean");
        expect(narrow.message).toContain("brand new");
        expect(narrow.rows.length).toBe(2);
    }, 120_000);

    test("a rename shows the old file deleted and the new one added, and the rows match", () => {
        const { narrow, full } = both({
            isGit: true,
            edits: [{ file: "clean.ts", renameTo: "moved.ts", ops: [{ find: "two", replace: "TWO-moved" }] }],
        });

        expect(narrow.rows).toEqual(full.rows);
        expect(narrow.message).toContain("TWO-moved");
        expect(narrow.message).toContain("Deleted");
    }, 120_000);

    test("a pure rename draws what the whole snapshot draws", () => {
        const { narrow, full } = both({ isGit: true, edits: [{ file: "clean.ts", renameTo: "moved.ts" }] });

        expect(narrow.rows).toEqual(full.rows);
        expect(narrow.message.split("\n").slice(1)).toEqual(full.message.split("\n").slice(1));
    }, 120_000);

    test("renameModule: the importers the journal reports are shown", () => {
        const current = arm({
            label: "module",
            isGit: true,
            seed: (repo) => {
                mkdirSync(join(repo, "src"));
                writeFileSync(join(repo, "src", "Foo.ts"), "export const Foo = 1;\n");
                writeFileSync(
                    join(repo, "src", "use.ts"),
                    'import { Foo } from "./Foo";\nexport const two = Foo + 1;\n'
                );
            },
        });
        const renameModule = { file: "src/Foo.ts", symbol: "Foo", to: "Bar", roots: ["src"] };
        const out = call({
            current,
            engine: ["--rename-module", "-"],
            stdin: SafeJSON.stringify(renameModule),
            hookInput: { cwd: current.repo, renameModule },
        });

        expect(statusReads([...out.preGit, ...out.postGit])).toEqual([]);
        expect(out.message).toContain("use.ts");
        expect(out.message).toContain("Bar");
        expect(out.message).not.toContain("not shown");
    }, 120_000);

    test("renameModule whose journal run is invisible says that other rewritten files are not shown", () => {
        const current = arm({
            label: "no-journal",
            isGit: true,
            seed: (repo) => {
                mkdirSync(join(repo, "src"));
                writeFileSync(join(repo, "src", "Foo.ts"), "export const Foo = 1;\n");
            },
        });
        const renameModule = { file: "src/Foo.ts", symbol: "Foo", to: "Bar", roots: ["src"] };
        // The engine files its run under another session, as a shared server with no caller scope would.
        current.env.FABLE_REPLACE_SESSION = "somebody-else";
        const out = call({
            current,
            engine: ["--rename-module", "-"],
            stdin: SafeJSON.stringify(renameModule),
            hookInput: { cwd: current.repo, renameModule },
        });

        expect(out.message).toContain("not shown");
    }, 120_000);

    test("a file over the copy caps that no journal line covers is said to have no before state", () => {
        const current = arm({
            label: "too-big",
            isGit: true,
            seed,
            diff: { maxNamedPathMB: 0.000001, clone: { maxFileMB: 0.000001 } },
        });
        current.env.FABLE_REPLACE_SESSION = "somebody-else";
        const out = call({
            current,
            engine: ["--edits", "-"],
            stdin: SafeJSON.stringify([EDITS[0]]),
            hookInput: { cwd: current.repo, edits: [EDITS[0]] },
        });

        expect(out.message).toContain("no captured before-state");
        expect(out.message).toContain("clean.ts");
        expect(out.message).not.toContain("TWO-clean");
    }, 120_000);

    test("a dry run writes no row and no message", () => {
        const current = arm({ label: "dry", isGit: true, seed });
        const out = call({
            current,
            engine: ["--edits", "-", "--dry"],
            stdin: SafeJSON.stringify([EDITS[0]]),
            hookInput: { cwd: current.repo, edits: [EDITS[0]], dryRun: true },
        });

        expect(out.message).toBe("");
        expect(out.rows).toEqual([]);
    }, 120_000);
});

describe("a narrow capture in process", () => {
    const diff = { ...DEFAULT_HOOKS_CONFIG.diff, highlight: "none" as const, columns: 0 };

    function begin(label: string): { repo: string; payload: HookPayload } {
        const repo = realpathSync(mkdtempSync(join(tmpdir(), `gt-scope-${label}-`)));
        writeFileSync(join(repo, "same.ts"), "one\n");
        const payload: HookPayload = {
            event: "PostToolUse",
            tool: "mcp__genesis-tools__genesis_replace",
            cwd: repo,
            sessionId: `gt-scope-${label}`,
            toolUseId: "toolu_1",
            command: "fable-replace same.ts",
            model: "",
            harness: "claude",
            caller: "claude",
            nativeDiffFiles: [],
            toolInput: { cwd: repo, file: "same.ts", find: "one", replace: "one" },
            raw: {},
        };
        return { repo, payload };
    }

    test("a file written back byte for byte draws nothing and logs nothing", () => {
        const { repo, payload } = begin("identical");
        capturePre(payload, diff);
        writeFileSync(join(repo, "same.ts"), "one\n");
        const logged: CapturedEdit[] = [];
        const decision = runDiffPost({
            payload,
            config: { ...DEFAULT_HOOKS_CONFIG, diff },
            record: (_payload, captures) => logged.push(...captures),
        });

        expect([decision.files, logged]).toEqual([[], []]);
    });

    test("neither pre hook prepares a status mode for a narrow call", async () => {
        const { payload } = begin("no-status");
        const prepared: string[] = [];
        const prepare = async (options: { phase: string }) => {
            prepared.push(options.phase);
            return { read: () => ({ head: null, entries: [] }) };
        };

        const deps = { prepare, eligible: () => true };

        await preStatus(payload, diff, captureStart(payload, diff), deps);
        expect(prepared).toEqual([]);

        const whole = captureStart(payload, { ...diff, watchNamedPaths: false });
        await preStatus(payload, diff, whole, deps);
        expect(prepared).toEqual(["pre"]);
    });

    test("with the named-path pass off, the call keeps the whole snapshot", () => {
        const { payload } = begin("unwatched");

        expect(captureStart(payload, diff).scope?.files.length).toBe(1);
        expect(captureStart(payload, { ...diff, watchNamedPaths: false }).scope).toBeUndefined();
    });
});
