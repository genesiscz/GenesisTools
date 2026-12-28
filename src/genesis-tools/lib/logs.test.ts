import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendFailure, type FailureCaller, type ToolFailure } from "@genesiscz/utils/cli/failures/record";
import { compressFile } from "@genesiscz/utils/compress/file";
import { crashReports } from "./crash-reports";
import { matchesDayLog, newestEntries, parseDayLogLine, prefilterFor } from "./day-log";
import { groupFailures, loadFailures, matchesFailure, usageGaps } from "./failures";
import { parseProfileLine, queryProfileLog } from "./profile-log";
import { daysIn, resolveWindow } from "./window";

const NOW = new Date(2026, 9, 22, 16, 0);

function caller(model: string | null, sessionId: string | null): FailureCaller {
    return {
        agent: sessionId ? "claude-code" : "unknown",
        sessionId,
        sessionTitle: null,
        model,
        effort: null,
        aiAgent: null,
        project: "app",
        repoRoot: "/repo",
        branch: "main",
        commitSha: null,
        worktreePath: null,
    };
}

function failure(overrides: Partial<ToolFailure>): ToolFailure {
    return {
        v: 1,
        id: "x",
        at: NOW.toISOString(),
        kind: "usage",
        tool: "git",
        command: "git base",
        argv: ["base", "--repo", "."],
        exitCode: 1,
        message: "error: unknown option '--repo'",
        errorName: null,
        stack: null,
        stderrTail: null,
        fatal: true,
        durationMs: 100,
        pid: 1,
        ppid: 0,
        cwd: "/repo",
        traceId: null,
        toolsRoot: "/repo",
        caller: caller("claude-sonnet-5-5", "s-111"),
        ...overrides,
    };
}

describe("crash reports", () => {
    it("lists a report it cannot read beside the others", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-crashes-"));
        // A folder under a report's name refuses the read the way a permission does, on every system.
        mkdirSync(join(dir, "bun-2026-12-26-041358.ips"));
        writeFileSync(join(dir, "bun-2026-12-26-041400.ips"), "not a report");
        const window = { from: new Date(0), to: new Date(Date.now() + 60_000) };

        expect(
            crashReports(window, dir)
                .map((report) => report.summary)
                .sort()
        ).toEqual(["the report could not be read", "the report has no process facts"]);
    });
});

describe("window", () => {
    it("reads relative and clock times and lists every day it touches", () => {
        const window = resolveWindow({ since: "2d", now: NOW });
        expect(window.from).toEqual(new Date(2026, 9, 20, 16, 0));
        expect(daysIn(window)).toEqual(["2026-10-20", "2026-10-21", "2026-10-22"]);
        expect(resolveWindow({ since: "09:30", now: NOW }).from).toEqual(new Date(2026, 9, 22, 9, 30));
        expect(() => resolveWindow({ since: "soon", now: NOW })).toThrow("--since soon is not a time");
        expect(() => resolveWindow({ since: "1h", until: "2h", now: NOW })).toThrow("--since 1h is after --until 2h");
    });
});

describe("failure filters and groups", () => {
    const rows = [
        failure({ id: "a" }),
        failure({ id: "b", caller: caller("claude-haiku-5-5", "s-222") }),
        failure({ id: "c", kind: "interrupt", exitCode: 130, message: null }),
        failure({
            id: "d",
            kind: "error",
            tool: "ts",
            command: "ts skeleton",
            argv: ["skeleton", "src"],
            message: "boom",
            caller: caller(null, null),
        }),
    ];

    it("leaves interrupts out unless asked and matches model by substring", () => {
        expect(rows.filter((row) => matchesFailure(row, {})).map((row) => row.id)).toEqual(["a", "b", "d"]);
        expect(rows.filter((row) => matchesFailure(row, { interrupts: true })).length).toBe(4);
        expect(rows.filter((row) => matchesFailure(row, { model: "HAIKU" })).map((row) => row.id)).toEqual(["b"]);
        expect(rows.filter((row) => matchesFailure(row, { agent: "unknown" })).map((row) => row.id)).toEqual(["d"]);
        expect(rows.filter((row) => matchesFailure(row, { grep: "--repo" })).map((row) => row.id)).toEqual(["a", "b"]);
    });

    it("lists a command deadline by default, by its kind, and by its child command under --grep", () => {
        const deadline = failure({
            id: "e",
            kind: "deadline",
            fatal: false,
            exitCode: null,
            message: "Command timed out after 60000ms (the default deadline of an Executor call): git fetch origin.",
            child: {
                command: ["git", "fetch", "origin"],
                cwd: "/repo",
                timeoutMs: 60_000,
                defaulted: true,
                reason: null,
            },
        });

        expect(matchesFailure(deadline, {})).toBe(true);
        expect(matchesFailure(deadline, { kinds: ["deadline"] })).toBe(true);
        expect(matchesFailure(rows[0], { kinds: ["deadline"] })).toBe(false);
        expect(matchesFailure({ ...deadline, message: null }, { grep: "fetch origin" })).toBe(true);
    });

    it("keeps only the newest N matches while reading when a limit is passed, and all of them without one", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-logs-failures-"));
        const at = (minute: number) => new Date(2026, 9, 22, 15, minute).toISOString();
        for (const [index, row] of rows.entries()) {
            appendFailure({ ...row, at: at(index) }, dir);
        }

        const window = resolveWindow({ since: "2h", now: NOW });
        expect(loadFailures({ window, dir, limit: 2 }).map((row) => row.id)).toEqual(["b", "d"]);
        expect(loadFailures({ window, dir }).map((row) => row.id)).toEqual(["a", "b", "d"]);
        expect(loadFailures({ window, dir, limit: 0 }).map((row) => row.id)).toEqual(["a", "b", "d"]);
    });

    it("counts groups and the sessions and models in each", () => {
        const groups = groupFailures(rows.slice(0, 2).concat(rows[3]), ["tool", "kind"]);
        expect(groups.map((group) => [group.key, group.count, group.sessions, group.models])).toEqual([
            [["git", "usage"], 2, 2, ["claude-sonnet-5-5", "claude-haiku-5-5"]],
            [["ts", "error"], 1, 0, []],
        ]);
    });

    it("groups refused command lines by what was refused, with examples", () => {
        expect(usageGaps(rows)).toEqual([
            {
                tool: "git",
                command: "git base",
                message: "error: unknown option '--repo'",
                count: 2,
                models: ["claude-haiku-5-5", "claude-sonnet-5-5"],
                examples: ["tools git base --repo ."],
            },
        ]);
    });
});

describe("day log", () => {
    const line = '{"level":50,"time":"2026-10-22T13:00:00.000Z","pid":42,"tool":"ai","msg":"[cmux] command failed"}';
    const window = { from: new Date("2026-10-22T12:00:00Z"), to: new Date("2026-10-22T14:00:00Z") };

    it("parses a pino line and filters by level, tool, pid and text", () => {
        const entry = parseDayLogLine(line);
        expect(entry && [entry.level, entry.pid, entry.tool, entry.msg]).toEqual([
            50,
            42,
            "ai",
            "[cmux] command failed",
        ]);
        if (!entry) {
            return;
        }

        expect(matchesDayLog(entry, { window, minLevel: 40, tool: "ai", pid: 42, grep: "CMUX" }, line)).toBe(true);
        expect(matchesDayLog(entry, { window, minLevel: 60 }, line)).toBe(false);
        expect(matchesDayLog(entry, { window: { from: window.to, to: window.to } }, line)).toBe(false);
        expect(parseDayLogLine("not json")).toBeNull();
    });

    it("picks the narrowest rg prefilter, and none for a plain window", () => {
        expect(prefilterFor({ window, pid: 42, tool: "ai" })).toEqual({ pattern: '"pid":42,', fixed: true });
        expect(prefilterFor({ window, minLevel: 50 })).toEqual({ pattern: '"level":(50|60)[,}]', fixed: false });
        expect(prefilterFor({ window, minLevel: 30 })).toBeNull();
    });

    it("keeps the newest records of a stream out of order, holding at most twice the limit", () => {
        const entry = (second: number) => ({
            time: `2026-10-22T13:00:${String(second).padStart(2, "0")}.000Z`,
            level: 30,
            pid: 1,
            tool: null,
            msg: String(second),
            record: {},
        });
        const seconds = Array.from({ length: 60 }, (_, index) => (index * 37) % 60);
        const newest = newestEntries(5);
        let most = 0;
        for (const second of seconds) {
            newest.add(entry(second));
            most = Math.max(most, newest.held());
        }

        expect(newest.result().map((kept) => kept.msg)).toEqual(["55", "56", "57", "58", "59"]);
        expect(most).toBeLessThanOrEqual(10);
        const all = newestEntries(undefined);
        for (const second of [3, 1, 2]) {
            all.add(entry(second));
        }

        expect(all.result().map((kept) => kept.msg)).toEqual(["1", "2", "3"]);
    });
});

describe("profile log", () => {
    it("reads milliseconds, seconds and a trace id, and skips a summary line", () => {
        expect(
            parseProfileLine("[profile:cli] claude info exit=0 cpu=254ms rss=78MB caller=shell 160.03ms pid=16615", "d")
        ).toEqual({
            day: "d",
            scope: "cli",
            label: "claude info exit=0 cpu=254ms rss=78MB caller=shell",
            ms: 160.03,
            traceId: null,
            pid: 16615,
        });
        expect(parseProfileLine("[profile:agent-sessions] walk 1.5s trace=2e100b3a pid=9", "d")?.ms).toBe(1500);
        expect(parseProfileLine("── cli ──", "d")).toBeNull();
    });

    it("keeps only the slowest N while reading when --top reaches it, in the order a full sort gives", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-logs-profile-"));
        const ms = [120, 900, 40, 900, 300, 5];
        writeFileSync(
            join(dir, "2026-10-22-profiling.log"),
            `${ms.map((value, index) => `[profile:cli] step${index} ${value}ms pid=${index}`).join("\n")}\n`
        );
        const query = { days: ["2026-10-22"], minMs: 0, dir };
        const all = queryProfileLog(query).sort((a, b) => b.ms - a.ms);
        expect(queryProfileLog({ ...query, top: 3 }).map((entry) => entry.label)).toEqual(
            all.slice(0, 3).map((entry) => entry.label)
        );
        expect(queryProfileLog({ ...query, top: 3 }).map((entry) => entry.label)).toEqual(["step1", "step3", "step4"]);
        expect(queryProfileLog(query)).toHaveLength(6);
    });
});

describe("days the daily pass compressed", () => {
    it("logs failures and logs profile read a day stored as .zst beside a plain one", async () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-logs-zst-"));
        appendFailure(failure({ id: "old", at: new Date(2026, 9, 20, 12).toISOString() }), dir);
        appendFailure(failure({ id: "new", at: new Date(2026, 9, 22, 12).toISOString() }), dir);
        writeFileSync(join(dir, "2026-10-20-profiling.log"), "[profile:cli] step 900ms pid=1\n");

        for (const name of ["2026-10-20-failures.jsonl", "2026-10-20-profiling.log"]) {
            await compressFile({ source: join(dir, name) });
            unlinkSync(join(dir, name));
        }

        const window = resolveWindow({ since: "3d", now: NOW });
        expect(loadFailures({ window, dir }).map((row) => row.id)).toEqual(["old", "new"]);
        expect(queryProfileLog({ days: ["2026-10-20"], dir }).map((entry) => entry.ms)).toEqual([900]);
    });
});
