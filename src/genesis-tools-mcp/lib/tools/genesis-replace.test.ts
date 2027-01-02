import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAsCaller } from "@genesiscz/utils/agent/runtime";
import { env } from "@genesiscz/utils/env";
import { isJsonObject, SafeJSON } from "@genesiscz/utils/json";
import { answerText } from "@genesiscz/utils/mcp/tool-entry";
import type { RunReportJson } from "../../../../plugins/genesis-tools/skills/fable-replace/scripts/types";
import {
    FABLE_REPLACE_CLI_PATH,
    handleGenesisReplace,
    handleGenesisReplaceFind,
    type ReplaceChildRequest,
    type ReplaceChildResult,
    spawnCli,
} from "./genesis-replace";

/** Absolute and existing; the fake spawner never runs anything in it. */
const CWD = tmpdir();
const EDITS = [{ file: "a.ts", ops: [{ find: "oldName", replace: "newName" }] }];

function fakeSpawner(result: Partial<ReplaceChildResult> = {}) {
    const calls: ReplaceChildRequest[] = [];
    const spawn = async (request: ReplaceChildRequest): Promise<ReplaceChildResult> => {
        calls.push(request);
        return { exitCode: 0, stdout: "", stderr: "", ...result };
    };

    return { calls, spawn };
}

function runReport(overrides: Record<string, unknown> = {}): RunReportJson {
    return {
        v: 1,
        ok: true,
        exitCode: 0,
        dryRun: true,
        missCount: 0,
        written: [],
        files: [
            {
                file: "a.ts",
                action: "edited",
                diffStat: { added: 1, removed: 1 },
                ops: [{ status: "OK", desc: "oldName", expected: 1, found: 1, lines: [1] }],
                postConditionFailures: [],
            },
        ],
        ...overrides,
    };
}

function answerOf(answer: Awaited<ReturnType<typeof handleGenesisReplace>>) {
    if (typeof answer === "string") {
        throw new Error(`expected an answer object, got the text "${answer}"`);
    }

    return answer;
}

/** A failure's one text block, parsed: what a code-mode REPL hands its caller as e.detail when the call throws. */
function detailOf(answer: Awaited<ReturnType<typeof handleGenesisReplace>>): Record<string, unknown> {
    const object = answerOf(answer);
    expect(object.isError).toBe(true);
    const detail: unknown = SafeJSON.parse(object.text, { strict: true });
    if (!isJsonObject(detail)) {
        throw new Error(`the failure text is not one JSON object: ${object.text}`);
    }

    expect(object.structuredContent).toEqual(detail);
    return detail;
}

describe("genesis_replace with a fake spawner", () => {
    test("after a failed temporary run or resolve, the next step matches what is on disk and what the tool takes", async () => {
        const failed = async (report: Record<string, unknown>, args: Record<string, unknown>): Promise<string> => {
            const { spawn } = fakeSpawner({ exitCode: 1, stdout: SafeJSON.stringify({ v: 1, ok: false, ...report }) });
            return answerOf(await handleGenesisReplace({ cwd: CWD, ...args }, { spawn })).text;
        };
        const temporary = { edits: EDITS, temporarily: "bun test" };
        const restored = await failed({ exitCode: 1, commandExit: 3, restored: 1 }, temporary);
        expect(restored).toContain("Every file is back as it was. The command exited 3");
        expect(restored).not.toContain("stay written");
        const blocked = await failed(
            { exitCode: 3, commandExit: 0, blocked: [{ file: "a.ts", reason: "it changed during the run" }] },
            temporary
        );
        expect(blocked).toContain("The files in blocked stay changed");

        const resolve = await failed(
            { exitCode: 1, retry: "/tmp/retry/resolve.json" },
            { resolve: { "c1-0a1b": "ours" }, edits: EDITS }
        );
        expect(resolve).toContain("with resolve and edits inline");
        expect(resolve).not.toContain("editsFile");
    });

    test("a dry edits call sends the edits on stdin and answers the child's report as structuredContent", async () => {
        const report = runReport();
        const { calls, spawn } = fakeSpawner({ stdout: SafeJSON.stringify(report), stderr: "spec: 1 file(s)\n" });
        const answer = answerOf(await handleGenesisReplace({ cwd: CWD, edits: EDITS, dryRun: true }, { spawn }));

        expect(calls).toHaveLength(1);
        const [call] = calls;
        expect(call.argv[0]).toBe(process.execPath);
        expect(call.argv[1]).toBe(FABLE_REPLACE_CLI_PATH);
        expect(existsSync(call.argv[1])).toBe(true);
        expect(call.argv.slice(2)).toEqual([
            ...["--edits", "-", "--json", "--cwd", CWD, "--dry", "--diff", "stat"],
            ...["--report", "short"],
        ]);
        expect(SafeJSON.parse(call.stdin ?? "", { strict: true })).toEqual(EDITS);
        expect(call.cwd).toBe(CWD);
        expect(call.timeoutMs).toBe(16 * 60_000);
        expect(call.env.NO_COLOR).toBe("1");

        expect(answer.structuredContent).toEqual(report);
        expect(answer.isError).toBe(false);
        expect(SafeJSON.parse(answer.text, { strict: true })).toEqual(report);
    });

    test("a failed run answers isError with ONE text block: the report as JSON, its summary keeping the stderr tail", async () => {
        const report = runReport({ ok: false, exitCode: 1, dryRun: false, missCount: 1 });
        const stderr = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join("\n");
        const { spawn } = fakeSpawner({ exitCode: 1, stdout: SafeJSON.stringify(report), stderr });
        const detail = detailOf(await handleGenesisReplace({ cwd: CWD, edits: EDITS }, { spawn }));
        const lines = String(detail.summary).split("\n");

        expect(detail).toMatchObject(report);
        expect(lines[0]).toBe("genesis_replace: FAILED, exit 1, 1 file(s), 0 written, 1 MISS");
        expect(lines.slice(2)).toHaveLength(60);
        expect(lines[2]).toBe("… 41 earlier stderr line(s) cut");
        expect(lines.at(-1)).toBe("line 100");
        expect(String(detail.summary)).not.toContain("line 41\n");
    });

    test("a MISS names its reason in the summary, and exit 3 keeps written, backupDir and the rollback command", async () => {
        const missed = runReport({
            ok: false,
            exitCode: 1,
            dryRun: false,
            missCount: 1,
            files: [
                {
                    file: "a.ts",
                    action: "unchanged",
                    ops: [{ status: "MISS", desc: 'replace "oldName"', reason: "needle not found." }],
                    postConditionFailures: [],
                },
            ],
        });
        const missSpawner = fakeSpawner({ exitCode: 1, stdout: SafeJSON.stringify(missed) });
        const miss = detailOf(await handleGenesisReplace({ cwd: CWD, edits: EDITS }, { spawn: missSpawner.spawn }));
        expect(String(miss.summary)).toContain('MISS a.ts: replace "oldName": needle not found.');

        const red = runReport({
            ok: false,
            exitCode: 3,
            dryRun: false,
            written: ["Bar.ts", "a.ts"],
            files: [
                { file: "Foo.ts", renamedTo: "Bar.ts", action: "renamed", ops: [], postConditionFailures: [] },
                { file: "a.ts", action: "edited", ops: [], postConditionFailures: [] },
            ],
            backupDir: "/tmp/fixture-backup",
            verify: { command: "false", status: "fail", exitCode: 1, timedOut: false, control: "caught", shown: [] },
        });
        const redSpawner = fakeSpawner({ exitCode: 3, stdout: SafeJSON.stringify(red) });
        const written = detailOf(await handleGenesisReplace({ cwd: CWD, edits: EDITS }, { spawn: redSpawner.spawn }));
        expect(written).toMatchObject({ exitCode: 3, written: ["Bar.ts", "a.ts"], backupDir: "/tmp/fixture-backup" });
        // written is plain paths; the summary a person reads shows the rename as its pair.
        expect(String(written.summary)).toContain("keep the sweep: Foo.ts → Bar.ts, a.ts.");
        expect(String(written.summary)).toContain("verify fail (control caught)");
        expect(String(written.summary)).toContain("'--rollback' '/tmp/fixture-backup'");
    });

    test("spawn failure and a file cwd produce parseable failures", async () => {
        const fixture = mkdtempSync(join(tmpdir(), "replace-launch-"));
        const file = join(fixture, "file");
        writeFileSync(file, "fixture");
        try {
            const invalid = detailOf(await handleGenesisReplace({ cwd: file, edits: EDITS }));
            expect(invalid.exitCode).toBe(2);
        } finally {
            rmSync(fixture, { recursive: true, force: true });
        }
        const failed = detailOf(
            await handleGenesisReplace(
                { cwd: CWD, edits: EDITS },
                {
                    spawn: async () => {
                        throw new Error("fixture launch failure");
                    },
                }
            )
        );
        expect(failed.ok).toBe(false);
        expect(String(failed.summary)).toContain("outcome is unknown");
    });

    test("a stray stdout line before the report does not hide it", async () => {
        const report = runReport();
        const { spawn } = fakeSpawner({ stdout: `a stray line\n${SafeJSON.stringify(report)}\n` });
        const answer = answerOf(await handleGenesisReplace({ cwd: CWD, edits: EDITS, dryRun: true }, { spawn }));

        expect(answer.isError).toBe(false);
        expect(answer.structuredContent).toEqual(report);
    });

    test("a child without one JSON report is a failure report with its exit code and the ends of its output", async () => {
        const crashed = fakeSpawner({ exitCode: 2, stdout: "spec: 1 file(s)\n", stderr: "TypeError: boom\n" });
        const crash = detailOf(await handleGenesisReplace({ cwd: CWD, edits: EDITS }, { spawn: crashed.spawn }));

        expect(crash).toMatchObject({
            v: 1,
            ok: false,
            exitCode: 2,
            error: "the fable-replace CLI exited 2 without a JSON report on stdout",
        });
        expect(String(crash.summary)).toContain(
            "genesis_replace: the fable-replace CLI exited 2 without a JSON report on stdout."
        );
        expect(String(crash.summary)).toContain("spec: 1 file(s)");
        expect(String(crash.summary)).toContain("TypeError: boom");

        const otherShape = fakeSpawner({ stdout: '{"v":2,"ok":true}' });
        detailOf(await handleGenesisReplace({ cwd: CWD, edits: EDITS }, { spawn: otherShape.spawn }));

        const stopped = fakeSpawner({ exitCode: null, stoppedBy: "deadline" });
        const late = detailOf(await handleGenesisReplace({ cwd: CWD, edits: EDITS }, { spawn: stopped.spawn }));
        expect(late).toMatchObject({ exitCode: null, stoppedBy: "deadline" });
        expect(String(late.summary)).toContain("was stopped after 16 minutes");
    });

    test("a bad call is refused before any spawn, as an exit 2 report", async () => {
        const { calls, spawn } = fakeSpawner({ stdout: SafeJSON.stringify(runReport()) });
        const refusals: Array<[Record<string, unknown>, string]> = [
            [{ cwd: "repo", edits: EDITS }, "cwd must be an absolute path"],
            [{ edits: EDITS }, "cwd is required"],
            [{ cwd: join(CWD, "no-such-folder-for-genesis-replace"), edits: EDITS }, "does not exist"],
            [
                { cwd: CWD },
                "pass one edit (file with find and replace, insertAfter, insertBefore or append) or exactly one of",
            ],
            [{ cwd: CWD, edits: EDITS, spec: "@@ a.ts" }, "(got edits and spec)"],
            [{ cwd: CWD, edits: [] }, "edits must be a non-empty array"],
            [{ cwd: CWD, edits: EDITS, dry: true }, 'unknown argument "dry"'],
            [{ cwd: CWD, edits: EDITS, diff: "huge" }, "diff must be one of none, stat, full"],
            [{ cwd: CWD, edits: EDITS, verifyControl: "swift" }, "verifyControl must be one of ts"],
            [{ cwd: CWD, renameModule: "Foo" }, "renameModule must be an object"],
            [
                { cwd: CWD, edits: EDITS, file: "a.ts", find: "x", replace: "y" },
                "file, find, replace stand beside edits",
            ],
            [{ cwd: CWD, spec: "@@ a.ts", file: "a.ts", append: "x" }, "(got edits and spec)"],
            [{ cwd: CWD, conflicts: "yes" }, "conflicts takes true"],
            [{ cwd: CWD, resolve: ["ours"] }, "resolve must be an object"],
            [{ cwd: CWD, undo: "--rollback" }, "undo must be the undo id"],
            [
                { cwd: CWD, edits: EDITS, temporarily: { command: "true", expects: "fail" } },
                'unknown argument "expects"',
            ],
            [{ cwd: CWD, edits: EDITS, temporarily: { expect: "fail" } }, "temporarily needs a command"],
            [{ cwd: CWD, edits: EDITS, check: "slow" }, "check must be one of none, fast, full"],
            [{ cwd: CWD, edits: EDITS, report: "long" }, "report must be one of short, full"],
        ];

        for (const [args, message] of refusals) {
            const detail = detailOf(await handleGenesisReplace(args, { spawn }));
            expect(detail).toMatchObject({ v: 1, ok: false, exitCode: 2 });
            expect(String(detail.error)).toContain(message);
            expect(detail.summary).toBe(detail.error);
        }

        expect(calls).toHaveLength(0);
    });

    test("the calling session and its harness reach the child's environment; sessionId counts for an unknown caller", async () => {
        const { calls, spawn } = fakeSpawner({ stdout: SafeJSON.stringify(runReport()) });
        const caller = { agent: "claude-code" as const, sessionId: "session-alpha", cwd: null };

        await runAsCaller(caller, () => handleGenesisReplace({ cwd: CWD, edits: EDITS }, { spawn }));
        await runAsCaller(caller, () =>
            handleGenesisReplace({ cwd: CWD, edits: EDITS, sessionId: "session-beta" }, { spawn })
        );
        const unknown = { agent: "claude-code" as const, sessionId: null, cwd: null };
        await runAsCaller(unknown, () =>
            handleGenesisReplace({ cwd: CWD, edits: EDITS, sessionId: "session-beta" }, { spawn })
        );

        const sessions = calls.map((call) => call.env.FABLE_REPLACE_SESSION);
        expect(sessions).toEqual(["session-alpha", "session-alpha", "session-beta"]);
        expect(calls.map((call) => call.env.FABLE_REPLACE_HARNESS)).toEqual(["claude", "claude", "claude"]);
    });

    test("in a caller scope the process's own harness session variables never reach the child", async () => {
        const { calls, spawn } = fakeSpawner({ stdout: SafeJSON.stringify(runReport()) });
        const unnamed = { agent: "unknown" as const, sessionId: null, cwd: null };
        env.testing.set("CLAUDE_CODE_SESSION_ID", "session-of-the-gateway");
        env.testing.set("FABLE_REPLACE_SESSION", "inherited-fable-session");
        env.testing.set("FABLE_REPLACE_HARNESS", "codex");
        try {
            await runAsCaller(unnamed, () => handleGenesisReplace({ cwd: CWD, edits: EDITS }, { spawn }));
            await handleGenesisReplace({ cwd: CWD, edits: EDITS }, { spawn });
        } finally {
            env.testing.unset("CLAUDE_CODE_SESSION_ID");
            env.testing.unset("FABLE_REPLACE_SESSION");
            env.testing.unset("FABLE_REPLACE_HARNESS");
        }

        expect(calls[0].env.CLAUDE_CODE_SESSION_ID).toBeUndefined();
        expect(calls[0].env.FABLE_REPLACE_SESSION).toBeUndefined();
        expect(calls[0].env.FABLE_REPLACE_HARNESS).toBeUndefined();
        // A stdio server has no caller scope: its environment is its host session's own.
        expect(calls[1].env.CLAUDE_CODE_SESSION_ID).toBe("session-of-the-gateway");
    });

    test("the spec and renameModule doors, the verify flags and the diff level reach the CLI", async () => {
        const { calls, spawn } = fakeSpawner({ stdout: SafeJSON.stringify(runReport()) });
        const spec = "@@ a.ts\n<<<\noldName\n===\nnewName\n>>>\n";
        const rename = { file: "src/Widget.ts", symbol: "Widget", to: "Gadget", roots: ["src"] };

        await handleGenesisReplace({ cwd: CWD, spec, diff: "full" }, { spawn });
        await handleGenesisReplace(
            { cwd: CWD, renameModule: rename, verify: "tsc-rs --noEmit -p tsconfig.json", verifyControl: "ts" },
            { spawn }
        );

        expect(calls[0].argv.slice(2)).toEqual(["--json", "--cwd", CWD, "--diff", "full", "--report", "short"]);
        expect(calls[0].stdin).toBe(spec);
        expect(calls[1].argv.slice(2)).toEqual([
            "--rename-module",
            "-",
            "--json",
            "--cwd",
            CWD,
            "--diff",
            "stat",
            "--report",
            "short",
            "--time-limit-ms",
            "90000",
            "--verify",
            "tsc-rs --noEmit -p tsconfig.json",
            "--verify-control",
            "ts",
        ]);
        expect(SafeJSON.parse(calls[1].stdin ?? "", { strict: true })).toEqual(rename);
    });

    test("a call with a file is one edit, and its unknown keys reach the engine, which names the right one", async () => {
        const { calls, spawn } = fakeSpawner({
            stdout: SafeJSON.stringify({ v: 1, ok: true, wrote: ["a.ts:1 +1 -1"] }),
        });
        const edit = { file: "a.ts", find: "oldName", replace: "newName", expect: 2 };
        const answer = answerOf(
            await handleGenesisReplace({ cwd: CWD, ...edit, check: "none", dryRun: true }, { spawn })
        );

        expect(answer.structuredContent).toEqual({ v: 1, ok: true, wrote: ["a.ts:1 +1 -1"] });
        expect(SafeJSON.parse(calls[0].stdin ?? "", { strict: true })).toEqual(edit);
        expect(calls[0].argv).toContain("--dry");
        expect(calls[0].argv.slice(-2)).toEqual(["--check", "none"]);

        const move = { move: { from: "a.ts", symbol: "x" }, to: "b.ts" };
        await handleGenesisReplace({ cwd: CWD, ...move, dryRun: true }, { spawn });
        expect(SafeJSON.parse(calls.pop()?.stdin ?? "", { strict: true })).toEqual(move);

        await handleGenesisReplace({ cwd: CWD, ...edit, check: "full" }, { spawn });
        expect(calls.pop()?.argv.slice(-4)).toEqual(["--check", "full", "--time-limit-ms", "90000"]);

        await handleGenesisReplace({ cwd: CWD, file: "a.ts", old_string: "x", new_string: "y" }, { spawn });
        expect(SafeJSON.parse(calls[1].stdin ?? "", { strict: true })).toEqual({
            file: "a.ts",
            old_string: "x",
            new_string: "y",
        });
    });

    test("the doors around an edit reach the CLI, each with its input on stdin", async () => {
        const { calls, spawn } = fakeSpawner({ stdout: SafeJSON.stringify({ v: 1, ok: true }) });
        const prove = { test: "bun test a.test.ts", without: ["a.ts"] };
        await handleGenesisReplace({ cwd: CWD, conflicts: true }, { spawn });
        await handleGenesisReplace({ cwd: CWD, resolve: { "c1-0a1b": "ours" }, edits: EDITS }, { spawn });
        await handleGenesisReplace({ cwd: CWD, prove }, { spawn });
        await handleGenesisReplace({ cwd: CWD, undo: "cli-1-abc" }, { spawn });
        await handleGenesisReplace({ cwd: CWD, edits: EDITS, temporarily: "bun test" }, { spawn });
        await handleGenesisReplace(
            { cwd: CWD, edits: EDITS, temporarily: { command: "bun test", expect: "fail" } },
            { spawn }
        );

        expect(calls.map(({ argv }) => argv.slice(2, 4))).toEqual([
            ["--conflicts", "--json"],
            ["--resolve", "-"],
            ["--prove", "-"],
            ["--undo", "cli-1-abc"],
            ["--edits", "-"],
            ["--edits", "-"],
        ]);
        expect(calls.slice(0, 3).map(({ stdin }) => stdin)).toEqual([
            undefined,
            SafeJSON.stringify({ resolve: { "c1-0a1b": "ours" }, edits: EDITS }),
            SafeJSON.stringify(prove),
        ]);
        expect(calls[4].argv.slice(-2)).toEqual(["--temporarily", "bun test"]);
        expect(calls[5].argv.slice(-4)).toEqual(["--temporarily", "bun test", "--expect", "fail"]);
        await handleGenesisReplace({ cwd: CWD, edits: EDITS, verify: "true" }, { spawn });
        await handleGenesisReplace({ cwd: CWD, edits: EDITS }, { spawn });
        const limited = calls.map(({ argv }) => argv.includes("--time-limit-ms"));
        expect(limited).toEqual([false, false, true, false, true, true, true, false]);
        expect(calls[7].argv).not.toContain("--check");

        await handleGenesisReplace({ cwd: CWD, edits: EDITS, check: "fast" }, { spawn });
        expect(calls.at(-1)?.argv.slice(-4)).toEqual(["--check", "fast", "--time-limit-ms", "90000"]);
    });

    test("a short failure keeps its reasons in its fields, and the summary says only what to do next", async () => {
        const failed = async (report: Record<string, unknown>, args: Record<string, unknown> = { edits: EDITS }) => {
            const { spawn } = fakeSpawner({ exitCode: 1, stdout: SafeJSON.stringify({ v: 1, ok: false, ...report }) });
            return detailOf(await handleGenesisReplace({ cwd: CWD, ...args }, { spawn }));
        };
        const missed = ['a.ts: "oldName": needle not found'];
        const miss = await failed({ exitCode: 1, missed, retry: "/tmp/retry/edits.json" });
        expect(miss.missed).toEqual(missed);
        expect(String(miss.summary)).toContain('send { cwd, retry: "/tmp/retry/edits.json", fix: { "[0]": {');
        expect(String(miss.summary)).not.toContain("needle not found");

        const fromFile = await failed(
            { exitCode: 1, missed, retry: "/tmp/retry/edits.json" },
            { editsFile: "/tmp/retry/edits.json" }
        );
        expect(String(fromFile.summary)).toContain('retry: "/tmp/retry/edits.json"');
        const second = await failed({
            exitCode: 1,
            missed: ['a.ts: [2].ops[1] replace "x": needle not found'],
            retry: "/tmp/retry/edits.json",
        });
        expect(String(second.summary)).toContain('fix: { "[2].ops[1]": {');
        const spec = await failed({ exitCode: 1, missed, retry: "/tmp/retry/spec.frspec" }, { spec: "@@ a.ts" });
        expect(String(spec.summary)).toContain("send { specFile } in place of spec");

        const red = await failed({ exitCode: 3, wrote: ["a.ts:1 +1 -1"], undo: "cli-1-abc" });
        expect(String(red.summary)).toContain('{ cwd, undo: "cli-1-abc" }');
        expect(String(red.summary)).toContain("Never send the same edits again");

        // With report: "full" the CLI sends the files and retry as an object, and the fix form stands there too.
        const full = await failed({
            exitCode: 1,
            files: [{ file: "a.ts", ops: [{ status: "MISS", desc: "x", reason: "needle", place: "[2].ops[1]" }] }],
            retry: { file: "/tmp/retry/edits.json", door: "edits", next: "x" },
        });
        expect(String(full.summary)).toContain('fix: { "[2].ops[1]": {');

        const refused = await failed({ exitCode: 2, error: "bad edits" });
        expect(refused).toMatchObject({ error: "bad edits", summary: "genesis_replace: FAILED, exit 2." });
    });

    test("retry and fix send the saved batch and only the keys that change", async () => {
        const { calls, spawn } = fakeSpawner({ stdout: SafeJSON.stringify(runReport()) });
        const fix = { "[1]": { find: "x" } };
        await handleGenesisReplace({ cwd: CWD, retry: "/tmp/retry/edits.json", fix, dryRun: true }, { spawn });
        expect(calls[0].argv.slice(2, 6)).toEqual(["--edits", "/tmp/retry/edits.json", "--fix", "-"]);
        expect(calls[0].argv).toContain("--dry");
        expect(SafeJSON.parse(calls[0].stdin ?? "", { strict: true })).toEqual(fix);
        const alone = detailOf(await handleGenesisReplace({ cwd: CWD, fix }, { spawn }));
        expect(String(alone.error)).toContain("it needs retry");
    });
    test("editsFile and specFile send the path and no stdin; a run that wrote nothing names the next call", async () => {
        const { calls, spawn } = fakeSpawner({ stdout: SafeJSON.stringify(runReport()) });
        await handleGenesisReplace({ cwd: CWD, editsFile: "/tmp/retry/edits.json" }, { spawn });
        await handleGenesisReplace({ cwd: CWD, specFile: "/tmp/retry/spec.frspec" }, { spawn });
        expect(calls[0].argv.slice(2, 4)).toEqual(["--edits", "/tmp/retry/edits.json"]);
        expect(calls[0].stdin).toBeUndefined();
        expect(calls[1].argv.slice(2, 4)).toEqual(["--spec", "/tmp/retry/spec.frspec"]);
        await handleGenesisReplace({ cwd: CWD, renameModuleFile: "/tmp/retry/rename-module.json" }, { spawn });
        expect(calls[2].argv.slice(2, 4)).toEqual(["--rename-module", "/tmp/retry/rename-module.json"]);
        expect(calls[2].stdin).toBeUndefined();

        const refused = detailOf(await handleGenesisReplace({ cwd: CWD, editsFile: "edits.json" }, { spawn }));
        expect(String(refused.error)).toContain("editsFile must be an absolute path");

        const retry = { file: "/tmp/retry/edits.json", door: "edits", next: "run it again" };
        const missed = runReport({ ok: false, exitCode: 1, missCount: 1, retry });
        const missSpawner = fakeSpawner({ exitCode: 1, stdout: SafeJSON.stringify(missed) });
        const miss = detailOf(await handleGenesisReplace({ cwd: CWD, edits: EDITS }, { spawn: missSpawner.spawn }));
        expect(String(miss.summary)).toContain("change that op in the variable");
        expect(String(miss.summary)).toContain('{ editsFile: "/tmp/retry/edits.json" } in place of edits');
        expect(String(miss.summary)).toContain("keeping cwd, dryRun");

        const fromFile = detailOf(
            await handleGenesisReplace({ cwd: CWD, editsFile: "/tmp/retry/edits.json" }, { spawn: missSpawner.spawn })
        );
        expect(String(fromFile.summary)).toContain("The input is the file /tmp/retry/edits.json");
        expect(String(fromFile.summary)).not.toContain("variable");
    });
});

describe("genesis_replace_find with a fake spawner", () => {
    const recon = {
        v: 1,
        pattern: "Widget",
        roots: ["."],
        total: 3,
        files: [
            { file: "src/Widget.ts", count: 2, declares: true },
            { file: "src/use.ts", count: 1, declares: false },
        ],
    };

    test("a literal find answers the ReconReport", async () => {
        const { calls, spawn } = fakeSpawner({ stdout: SafeJSON.stringify(recon) });
        const answer = answerOf(await handleGenesisReplaceFind({ cwd: CWD, pattern: "Widget" }, { spawn }));

        expect(calls[0].argv.slice(2)).toEqual(["--find-json", "-", "--cwd", CWD, "--json"]);
        expect(SafeJSON.parse(calls[0].stdin ?? "", { strict: true })).toMatchObject({
            pattern: "Widget",
            roots: ["."],
        });
        expect(answer.structuredContent).toEqual(recon);
        expect(answer.isError).toBeUndefined();
        expect(SafeJSON.parse(answerText(answer), { strict: true })).toEqual(recon);
    });

    test("typed find input preserves regexes and slash-leading literals", async () => {
        const { calls, spawn } = fakeSpawner({ stdout: SafeJSON.stringify(recon) });

        await handleGenesisReplaceFind(
            {
                cwd: CWD,
                pattern: 'from "./utils/(\\w+)"',
                regex: true,
                flags: "i",
                roots: ["src", "lib"],
                exts: [".ts"],
            },
            { spawn }
        );
        await handleGenesisReplaceFind({ cwd: CWD, pattern: "/utils/(old)" }, { spawn });

        expect(SafeJSON.parse(calls[0].stdin ?? "", { strict: true })).toEqual({
            pattern: 'from "./utils/(\\w+)"',
            regex: true,
            flags: "i",
            roots: ["src", "lib"],
            exts: [".ts"],
        });
        expect(SafeJSON.parse(calls[1].stdin ?? "", { strict: true })).toMatchObject({
            pattern: "/utils/(old)",
            regex: false,
        });
    });

    test("flags without regex, a missing pattern and a non-string root are refused before any spawn", async () => {
        const { calls, spawn } = fakeSpawner({ stdout: SafeJSON.stringify(recon) });
        const refusals: Array<[Record<string, unknown>, string]> = [
            [{ cwd: CWD, pattern: "x", flags: "i" }, "flags needs regex: true"],
            [{ cwd: CWD }, "pattern is required"],
            [{ cwd: CWD, pattern: "x", roots: [5] }, "non-empty string"],
        ];

        for (const [args, message] of refusals) {
            const detail = detailOf(await handleGenesisReplaceFind(args, { spawn }));
            expect(detail).toMatchObject({ v: 1, ok: false, exitCode: 2 });
            expect(String(detail.error)).toContain(message);
        }

        expect(calls).toHaveLength(0);
    });

    test("a failure report of the CLI answers isError, and its text is that report", async () => {
        const failed = {
            v: 1,
            ok: false,
            exitCode: 1,
            dryRun: false,
            missCount: 0,
            written: [],
            files: [],
            error: "boom",
        };
        const { spawn } = fakeSpawner({ exitCode: 1, stdout: SafeJSON.stringify(failed) });
        const detail = detailOf(await handleGenesisReplaceFind({ cwd: CWD, pattern: "x" }, { spawn }));

        expect(detail).toMatchObject(failed);
        expect(detail.summary).toBe("genesis_replace_find: FAILED, exit 1, error: boom");
    });
});

describe("the default spawner", () => {
    test("a cancelled CLI leaves no owned control probe in the worktree", async () => {
        const fixture = mkdtempSync(join(tmpdir(), "replace-control-cancel-"));
        writeFileSync(join(fixture, "a.ts"), "export const oldName = 1;\n");
        try {
            const ended = await spawnCli({
                cwd: fixture,
                env: { ...env.getProcessEnv(), FABLE_REPLACE_SCRATCH_ROOT: join(fixture, "backup") },
                argv: [
                    process.execPath,
                    FABLE_REPLACE_CLI_PATH,
                    "--edits",
                    "-",
                    "--json",
                    "--verify",
                    "sleep 30",
                    "--verify-control",
                    "ts",
                ],
                stdin: SafeJSON.stringify(EDITS),
                timeoutMs: 1500,
            });
            expect(ended.stoppedBy).toBe("deadline");
            expect(readFileSync(join(fixture, "a.ts"), "utf8")).toContain("newName");
            expect(readdirSync(fixture).some((file) => file.startsWith("fable-replace-probe"))).toBe(false);
        } finally {
            rmSync(fixture, { recursive: true, force: true });
        }
    });

    test("a deadline ends the verifier descendant as well as its shell", async () => {
        const stopped = await spawnCli({
            cwd: CWD,
            env: env.getProcessEnv(),
            timeoutMs: 100,
            argv: ["sh", "-c", "sleep 30 & echo $!; wait"],
        });
        expect(stopped.stoppedBy).toBe("deadline");
        const pid = Number(stopped.stdout.trim());
        expect(pid).toBeGreaterThan(1);
        const probe = Bun.spawn(["ps", "-p", String(pid), "-o", "stat="], {
            env: env.getProcessEnv(),
            stdout: "pipe",
            stderr: "pipe",
        });
        const state = (await new Response(probe.stdout).text()).trim();
        await probe.exited;
        expect(state === "" || state.startsWith("Z")).toBe(true);
    });

    test("a pathological regex is interrupted by the independent child deadline", async () => {
        const result = await spawnCli({
            cwd: CWD,
            env: env.getProcessEnv(),
            timeoutMs: 100,
            argv: [process.execPath, "-e", '/^(a+)+$/.test("a".repeat(100000) + "!");'],
        });
        expect(result.stoppedBy).toBe("deadline");
        expect(result.exitCode).not.toBe(0);
    });

    test("an oversized child report ends with a bounded output-limit failure", async () => {
        const result = await spawnCli({
            cwd: CWD,
            env: env.getProcessEnv(),
            timeoutMs: 5000,
            argv: [process.execPath, "-e", 'process.stdout.write("x".repeat(9 * 1024 * 1024));'],
        });
        expect(result.stoppedBy).toBe("output-limit");
        expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(8 * 1024 * 1024);
    });

    test("feeds stdin, and ends the child on a cancel or at its deadline", async () => {
        const base = { cwd: CWD, env: env.getProcessEnv(), timeoutMs: 60_000 };
        const cancel = new AbortController();
        setTimeout(() => cancel.abort(), 50);
        const started = Date.now();
        const [echoed, cancelled, late] = await Promise.all([
            spawnCli({ ...base, argv: ["cat"], stdin: "hello from stdin" }),
            spawnCli({ ...base, argv: ["sleep", "30"], signal: cancel.signal }),
            spawnCli({ ...base, argv: ["sleep", "30"], timeoutMs: 50 }),
        ]);

        expect(echoed).toEqual({ exitCode: 0, stdout: "hello from stdin", stderr: "" });
        expect(cancelled.stoppedBy).toBe("cancelled");
        expect(late.stoppedBy).toBe("deadline");
        expect(Date.now() - started).toBeLessThan(10_000);
    });
});

describe("genesis_replace with the real CLI", () => {
    test("one call writes a fixture, genesis_replace_find counts it, and a MISS and a red verify answer their report", async () => {
        const base = mkdtempSync(join(tmpdir(), "genesis-replace-"));
        const repo = join(base, "repo");
        mkdirSync(repo);
        env.testing.set("FABLE_REPLACE_SCRATCH_ROOT", join(base, "scratch"));
        try {
            for (const name of ["a.ts", "b.ts", "c.ts"]) {
                writeFileSync(join(repo, name), `export const oldName = "${name}";\n`);
            }

            const edits = ["a.ts", "b.ts", "c.ts"].map((file) => ({
                file,
                ops: [{ find: "oldName", replace: "newName" }],
            }));
            const written = answerOf(await handleGenesisReplace({ cwd: repo, edits, report: "full" }));
            expect(written.isError).toBe(false);
            expect(written.structuredContent).toMatchObject({ v: 1, ok: true, exitCode: 0 });
            expect(readFileSync(join(repo, "b.ts"), "utf8")).toBe('export const newName = "b.ts";\n');

            const found = answerOf(await handleGenesisReplaceFind({ cwd: repo, pattern: "newName" }));
            expect(found.structuredContent).toMatchObject({ v: 1, total: 3 });

            // "e" occurs three times in "export const newName", so a one-letter replacement found by chance is no earlier run.
            const missEdits = [{ file: "a.ts", ops: [{ find: "nope-not-there", replace: "e" }] }];
            const miss = detailOf(await handleGenesisReplace({ cwd: repo, edits: missEdits, report: "full" }));
            expect(miss).toMatchObject({ ok: false, exitCode: 1, written: [], files: [{ file: "a.ts" }] });
            expect("backupDir" in miss).toBe(false);
            expect(String(miss.summary)).toContain("needle not found");
            expect(String(miss.summary)).not.toContain("REPLACEMENT");

            const redEdits = [{ file: "c.ts", ops: [{ find: "newName", replace: "laterName" }] }];
            const red = detailOf(
                await handleGenesisReplace({ cwd: repo, edits: redEdits, verify: "false", report: "full" })
            );
            expect(red).toMatchObject({ ok: false, exitCode: 3, written: ["c.ts"], verify: { status: "fail" } });
            expect(existsSync(join(String(red.backupDir), "fable-replace-manifest.json"))).toBe(true);
            expect(String(red.summary)).toContain(`'--rollback' '${String(red.backupDir)}'`);
        } finally {
            env.testing.unset("FABLE_REPLACE_SCRATCH_ROOT");
            rmSync(base, { recursive: true, force: true });
        }
    });

    test("one flat edit answers in under 300 characters, a wrong key names the right one, and undo takes it back", async () => {
        const base = mkdtempSync(join(tmpdir(), "genesis-replace-flat-"));
        const repo = join(base, "repo");
        mkdirSync(repo);
        env.testing.set("FABLE_REPLACE_SCRATCH_ROOT", join(base, "scratch"));
        env.testing.set("FABLE_REPLACE_HOME", join(base, "home"));
        try {
            const old = "export const one = 1;\nexport const two = 2;\n";
            writeFileSync(join(repo, "a.ts"), old);
            const edit = { cwd: repo, file: "a.ts", find: "two = 2", replace: "two = 3" };
            const landed = answerOf(await handleGenesisReplace(edit));
            expect(landed.structuredContent).toMatchObject({ ok: true, wrote: ["a.ts:2 +1 -1"] });
            expect(landed.text.length).toBeLessThan(300);

            const wrong = detailOf(await handleGenesisReplace({ ...edit, find: undefined, op: "two" }));
            expect(wrong).toMatchObject({ exitCode: 2 });
            expect(String(wrong.error)).toContain('did you mean "ops"');

            const undo = (landed.structuredContent as Record<string, unknown>).undo;
            expect(answerOf(await handleGenesisReplace({ cwd: repo, undo })).isError).toBe(false);
            expect(readFileSync(join(repo, "a.ts"), "utf8")).toBe(old);
        } finally {
            env.testing.unset("FABLE_REPLACE_SCRATCH_ROOT");
            env.testing.unset("FABLE_REPLACE_HOME");
            rmSync(base, { recursive: true, force: true });
        }
    });
});
