import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolveHistoryProvider } from "@genesiscz/utils/agent-sessions/provider";
import type { ResolvedTranscript, TranscriptTool, TranscriptTurn } from "@genesiscz/utils/ai/transcripts";
import { SafeJSON } from "@genesiscz/utils/json";
import { getLogger } from "@genesiscz/utils/logger";
import {
    code,
    composeHandoff,
    gist,
    type HandoffRange,
    HandoffRangeError,
    handoffWindowHolds,
    selectRange,
} from "./handoff";
import {
    cachedInsightsFit,
    catalogPricer,
    insightsCacheKey,
    postSessionHandoff,
    reserveHandoffPath,
    saveHandoff,
    stuckSessions,
} from "./index";
import {
    defaultStuckThresholds,
    normalizeStuckThresholds,
    parseThresholdFlag,
    readStuckThresholds,
    stuckVerdict,
    updateStuckThresholds,
} from "./stuck";

const T0 = Date.parse("2026-01-10T10:00:00.000Z");

function iso(offsetSeconds: number): string {
    return new Date(T0 + offsetSeconds * 1000).toISOString();
}

function tool(id: string, name: string, preview: string, extra: Partial<TranscriptTool> = {}): TranscriptTool {
    return { id, name, inputPreview: preview, result: "ok", isError: false, ...extra };
}

function user(id: string, text: string, at: number): TranscriptTurn {
    return { id, role: "user", at: iso(at), text, tools: [] };
}

function assistant(id: string, at: number, extra: Partial<TranscriptTurn> = {}): TranscriptTurn {
    return { id, role: "assistant", at: iso(at), text: "", tools: [], ...extra };
}

describe("catalogPricer", () => {
    test("the catalog pricer prices a listed model at list rates and refuses an unknown one", () => {
        const price = catalogPricer("claude");
        const call = { input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0, reasoning: 0, at: iso(0) };

        expect(price({ ...call, model: "claude-sonnet-4-5-20250929" })).toBeCloseTo(0.45);
        expect(price({ ...call, model: "invented-model-9" })).toBeNull();
        expect(price({ ...call, model: null })).toBeNull();
    });

    test("a model is priced through its harness's candidate ladder, as the spend reports price it", () => {
        const price = catalogPricer("grok");
        const call = { input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0, reasoning: 0, at: iso(0) };

        expect(price({ ...call, model: "grok-4.6-build" })).not.toBeNull();
        expect(price({ ...call, model: "grok-4.6-build" })).toBe(price({ ...call, model: "grok-4.6" }));
    });

    test("a recorded list-price cost replaces the catalog price, for a listed and for an unlisted model", () => {
        const price = catalogPricer("claude");
        const call = { input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0, reasoning: 0, at: iso(0) };

        expect(price({ ...call, model: "claude-sonnet-4-5-20250929", recordedCostUsd: 1.23 })).toBe(1.23);
        expect(price({ ...call, model: "invented-model-9", recordedCostUsd: 0.5 })).toBe(0.5);
    });

    test("a recorded metering figure stands only where the catalog has no price", () => {
        const price = catalogPricer("grok");
        const call = { input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0, reasoning: 0, at: iso(0) };
        const listed = price({ ...call, model: "grok-4.6" });

        expect(price({ ...call, model: "grok-4.6", recordedCostUsd: 9.99 })).toBe(listed);
        expect(price({ ...call, model: "invented-model-9", recordedCostUsd: 0.5 })).toBe(0.5);
    });
});

describe("stuckVerdict", () => {
    const thresholds = defaultStuckThresholds();

    test("a listed session whose transcript cannot be read reports its own provider", async () => {
        const rows = async () => [
            {
                provider: "codex" as const,
                sessionId: "sess-codex-1",
                title: "Cart totals",
                cwd: "/work/shop",
                cwdShort: "shop",
                project: "shop",
                mtime: T0,
                model: null,
                account: null,
                // A folder where the transcript should be: reading it throws EISDIR.
                filePath: mkdtempSync(join(tmpdir(), "gt-stuck-")),
            },
        ];
        // Not about liveness: the default reads the real process table (0.6 s warm, 3 s cold).
        const [result] = await stuckSessions({ rows, thresholds, now: T0, liveSessions: async () => new Set() });

        expect(result?.provider).toBe("codex");
        expect(result?.error).toBeDefined();
    });

    test("a transcript that stays unreadable warns once per process, and every verdict still carries the error", async () => {
        const rows = async () => [
            {
                provider: "grok" as const,
                sessionId: "sess-asked-every-refresh",
                title: null,
                cwd: "/work/shop",
                cwdShort: "shop",
                project: "shop",
                mtime: T0,
                model: null,
                account: null,
                // The hub re-asks on every refresh; a folder where the transcript should be throws EISDIR each time.
                filePath: mkdtempSync(join(tmpdir(), "gt-stuck-")),
            },
        ];
        const warn = spyOn(getLogger(), "warn").mockImplementation(() => undefined);

        try {
            const options = { rows, thresholds, now: T0, liveSessions: async () => new Set<string>() };
            const first = await stuckSessions(options);
            const again = await stuckSessions(options);
            const warned = warn.mock.calls.filter((call) => call[1] === "stuck: transcript unreadable");

            expect(warned).toHaveLength(1);
            expect(first[0]?.error).toContain("EISDIR");
            expect(again[0]?.error).toBe(first[0]?.error);
        } finally {
            warn.mockRestore();
        }
    });

    test("a discovered session says whether a live agent process holds it, or null when ps fails", async () => {
        const row = (sessionId: string) => ({
            provider: "claude" as const,
            sessionId,
            title: null,
            cwd: "/work/shop",
            cwdShort: "shop",
            project: "shop",
            mtime: T0,
            model: null,
            account: null,
            filePath: join(mkdtempSync(join(tmpdir(), "gt-stuck-")), "missing.jsonl"),
        });
        const rows = async () => [row("sess-live"), row("sess-exited")];
        const found = await stuckSessions({
            rows,
            thresholds,
            now: T0,
            liveSessions: async () => new Set(["sess-live"]),
        });

        expect(found.map((entry) => [entry.sessionId, entry.running])).toEqual([
            ["sess-live", true],
            ["sess-exited", false],
        ]);
        const unknown = await stuckSessions({
            rows,
            thresholds,
            now: T0,
            liveSessions: async () => {
                throw new Error("ps failed");
            },
        });
        expect(unknown.map((entry) => entry.running)).toEqual([null, null]);
    });

    test("flags a call waiting past the threshold, and not before it", () => {
        const turns = [
            user("u1", "go", 0),
            assistant("a1", 10, { tools: [tool("t1", "Bash", "make test", { result: null })] }),
        ];
        const late = stuckVerdict({ turns, now: T0 + 10_000 + 11 * 60_000, thresholds });
        const early = stuckVerdict({ turns, now: T0 + 10_000 + 9 * 60_000, thresholds });

        expect(late?.kind).toBe("long-tool");
        expect(late?.tool).toBe("Bash");
        expect(late?.argument).toBe("make test");
        expect(late?.turnIndex).toBe(1);
        expect(early).toBeNull();
    });

    test("a sub-agent call, a dead session and an ended transcript are not stuck", () => {
        const agent = [
            user("u1", "go", 0),
            assistant("a1", 0, { tools: [tool("t1", "Agent", "research", { result: null })] }),
        ];
        const bash = [user("u1", "go", 0), assistant("a1", 0, { tools: [tool("t1", "Bash", "x", { result: null })] })];

        expect(stuckVerdict({ turns: agent, now: T0 + 30 * 60_000, thresholds })).toBeNull();
        expect(stuckVerdict({ turns: bash, now: T0 + 7 * 3_600_000, thresholds })).toBeNull();
        expect(stuckVerdict({ turns: bash, now: T0 + 30 * 60_000, thresholds, terminated: true })).toBeNull();
    });

    test("flags the same call repeated at the end, counting its failures", () => {
        const turns: TranscriptTurn[] = [user("u1", "fix", 0)];

        for (let i = 0; i < 6; i += 1) {
            turns.push(
                assistant(`a${i}`, 10 + i, { tools: [tool(`t${i}`, "Bash", "bun run  build", { isError: i > 0 })] })
            );
        }

        const verdict = stuckVerdict({ turns, now: T0 + 60_000, thresholds });

        expect(verdict?.kind).toBe("repeat-loop");
        expect(verdict?.count).toBe(6);
        expect(verdict?.failures).toBe(5);
        expect(verdict?.toolId).toBe("t0");
        expect(verdict?.detail).toContain("6 times in a row, 5 failed");
    });

    test("different full inputs, an ignored tool, an old loop and a new prompt all break a loop", () => {
        const edits: TranscriptTurn[] = [user("u1", "edit", 0)];
        const keys = new Map<string, string>();

        for (let i = 0; i < 5; i += 1) {
            edits.push(assistant(`a${i}`, 10 + i, { tools: [tool(`e${i}`, "Edit", "/a.ts")] }));
            keys.set(`e${i}`, `{"old":"${i}"}`);
        }

        const polls = edits.map((turn) => ({
            ...turn,
            tools: turn.tools.map((call) => ({ ...call, name: "BashOutput", inputPreview: "shell-1" })),
        }));
        const reset = [...edits.slice(0, 3), user("u2", "again", 13), ...edits.slice(3)];

        expect(stuckVerdict({ turns: edits, now: T0 + 60_000, thresholds })?.kind).toBe("repeat-loop");
        expect(stuckVerdict({ turns: edits, now: T0 + 60_000, thresholds, inputKeys: keys })).toBeNull();
        expect(stuckVerdict({ turns: polls, now: T0 + 60_000, thresholds })).toBeNull();
        expect(stuckVerdict({ turns: edits, now: T0 + 3_600_000, thresholds })).toBeNull();
        expect(stuckVerdict({ turns: reset, now: T0 + 60_000, thresholds })).toBeNull();
    });

    test("a task result inside a loop does not break it", () => {
        const loop: TranscriptTurn[] = [user("u1", "edit", 0)];

        for (let i = 0; i < 5; i += 1) {
            loop.push(assistant(`a${i}`, 10 + i, { tools: [tool(`e${i}`, "Edit", "/a.ts")] }));
        }

        const report: TranscriptTurn = {
            ...user("u2", "<task-notification> <task-id>b1example</task-id>", 13),
            parts: [{ kind: "task", id: "b1example", status: "completed" }],
        };
        const across = [...loop.slice(0, 3), report, ...loop.slice(3)];

        expect(stuckVerdict({ turns: across, now: T0 + 60_000, thresholds })?.kind).toBe("repeat-loop");
    });

    test("a waiting call wins over the loop it ends", () => {
        const turns: TranscriptTurn[] = [user("u1", "go", 0)];

        for (let i = 0; i < 5; i += 1) {
            turns.push(
                assistant(`a${i}`, i, { tools: [tool(`t${i}`, "Bash", "curl x", { result: i === 4 ? null : "ok" })] })
            );
        }

        expect(stuckVerdict({ turns, now: T0 + 15 * 60_000, thresholds })?.kind).toBe("long-tool");
    });
});

describe("stuck thresholds", () => {
    test("a hand-edited file is clamped and a wrong type falls back to the default", () => {
        const normalized = normalizeStuckThresholds({ toolMinutes: 0, repeats: "many", ignoreLongTools: ["Agent", 3] });

        expect(normalized.toolMinutes).toBe(1);
        expect(normalized.repeats).toBe(5);
        expect(normalized.ignoreLongTools).toEqual(["Agent"]);
    });

    test("a CLI flag outside the limits is an error, never clamped", () => {
        expect(parseThresholdFlag("repeats", "--repeats", "3")).toBe(3);
        expect(() => parseThresholdFlag("repeats", "--repeats", "1")).toThrow("from 2 to 100, got 1");
        expect(() => parseThresholdFlag("toolMinutes", "--tool-minutes", "2.5")).toThrow();
    });

    test("an update keeps the other fields and reset starts from the defaults", async () => {
        const path = join(mkdtempSync(join(tmpdir(), "hub-stuck-")), "stuck.json");
        await updateStuckThresholds({ toolMinutes: 15 }, path);
        const saved = await updateStuckThresholds({ repeats: 8 }, path);

        expect(saved.toolMinutes).toBe(15);
        expect(saved.repeats).toBe(8);
        expect(readStuckThresholds(path).repeats).toBe(8);
        expect(SafeJSON.parse(readFileSync(path, "utf8"))).toMatchObject({ toolMinutes: 15 });
        expect((await updateStuckThresholds({ reset: true }, path)).toolMinutes).toBe(10);
    });

    test("an update refuses thresholds that do not parse and keeps their bytes; reset and a read still work", async () => {
        const path = join(mkdtempSync(join(tmpdir(), "hub-stuck-")), "stuck.json");
        const truncated = '{"toolMinutes": 15, "repeats": 8, "idleMin';
        writeFileSync(path, truncated);

        expect(readStuckThresholds(path).toolMinutes).toBe(10);
        await expect(updateStuckThresholds({ repeats: 9 }, path)).rejects.toThrow(
            `the stuck thresholds ${path} do not parse`
        );
        expect(readFileSync(path, "utf8")).toBe(truncated);

        writeFileSync(path, "null");
        await expect(updateStuckThresholds({ repeats: 9 }, path)).rejects.toThrow("are not a JSON object");
        expect(readFileSync(path, "utf8")).toBe("null");

        // Negative controls: an update of a valid file keeps its other fields, and an explicit reset may replace any file.
        writeFileSync(path, '{"toolMinutes": 15}');
        expect(await updateStuckThresholds({ repeats: 9 }, path)).toMatchObject({ toolMinutes: 15, repeats: 9 });
        writeFileSync(path, truncated);
        expect((await updateStuckThresholds({ reset: true }, path)).toolMinutes).toBe(10);
    });
});

describe("composeHandoff", () => {
    function session(): TranscriptTurn[] {
        return [
            user("p1", "Build the export feature\nwith CSV support", 0),
            assistant("r1", 5, {
                text: "Done with the first part. The parser works.",
                tools: [
                    tool("w1", "Write", "/work/app/src/export.ts"),
                    tool("b1", "Bash", 'git commit -m "export"', {
                        result: "[feat/export 1a2b3c4d] add export\n 1 file changed",
                    }),
                ],
            }),
            user("p2", "/compact", 30),
            user("p3", "Now add the tests", 60),
            assistant("r3", 65, {
                text: "Tests are red.\n- [ ] fix the date column\nTODO: check the empty case",
                tools: [
                    tool("e1", "Edit", "/work/app/src/export.ts"),
                    tool("rd", "Read", "/work/app/README.md"),
                    tool("b2", "Bash", "bun run test", { isError: true, exitCode: 1, result: "\n1 fail\nmore" }),
                    tool("b3", "Bash", "bun run lint", { isError: true, exitCode: 2, result: "lint error" }),
                    tool("b4", "Bash", "bun run lint", { result: "clean" }),
                    tool("b5", "Bash", "bun run e2e", { result: null }),
                ],
            }),
        ];
    }

    const meta = {
        sessionId: "sess-1234-abcd",
        provider: "claude" as const,
        cwd: "/work/app",
        resumeCommand: "claude --resume sess-1234-abcd",
    };

    test("the last N prompts pick their turns up to the end", () => {
        expect(selectRange(session(), { last: 2 })).toEqual({ start: 2, end: 5, prompts: [2, 3] });
        expect(selectRange(session(), { from: 1, to: 1 })).toEqual({ start: 0, end: 2, prompts: [0] });
        expect(() => selectRange(session(), { from: 5, to: 9 })).toThrow(HandoffRangeError);
        expect(() => selectRange(session(), { last: 0 })).toThrow(HandoffRangeError);
        // A window with no prompt (the newest turns of a long session) rejects an invalid range the same way.
        const noPrompt = session().filter((turn) => turn.role !== "user");
        expect(() => selectRange(noPrompt, { from: 5, to: 2 }, 400)).toThrow(HandoffRangeError);
        expect(() => selectRange(noPrompt, { last: 0 }, 400)).toThrow(HandoffRangeError);
    });

    test("a window that handoffWindowHolds accepts composes the whole session's draft", () => {
        const turns = session();
        const ranges: HandoffRange[] = [{ last: 1 }, { last: 2 }, { from: 3, to: 4 }, { from: 1, to: 1 }];

        for (const range of ranges) {
            const whole = composeHandoff({ turns, meta, range });
            let accepted = 0;

            for (let offset = 0; offset < turns.length; offset++) {
                for (let end = offset + 1; end <= turns.length; end++) {
                    const window = turns.slice(offset, end);

                    if (handoffWindowHolds({ turns: window, offset, total: turns.length, range })) {
                        accepted++;
                        const draft = composeHandoff({ turns: window, offset, firstWorkPrompt: turns[0], meta, range });
                        expect(draft).toEqual(whole);
                    }
                }
            }

            expect(accepted).toBeGreaterThan(1);
        }

        // The last prompt has no reply in a window that stops before it, and a window after it holds no prompt.
        expect(handoffWindowHolds({ turns: turns.slice(0, 4), offset: 0, total: 5, range: { last: 1 } })).toBe(false);
        expect(handoffWindowHolds({ turns: turns.slice(4), offset: 4, total: 5, range: { last: 1 } })).toBe(false);
    });

    test("the brief names the goal, the work, the files, the commits and what is still open", () => {
        const draft = composeHandoff({ turns: session(), meta, range: { last: 2 } });

        expect(draft.title).toBe("Continue: Build the export feature");
        // A range opening with /compact still states the task.
        expect(draft.goal).toBe("Now add the tests");
        expect([draft.fromNumber, draft.toNumber, draft.promptCount]).toEqual([3, 4, 2]);
        expect(draft.changedFiles).toEqual([{ path: "/work/app/src/export.ts", edits: 1, writes: 0, reads: 0 }]);
        expect(draft.readFiles).toEqual(["/work/app/README.md"]);
        expect(draft.openItems).toEqual([
            "Bash was still running: `bun run e2e`",
            "Bash failed (exit 1): `bun run test`: 1 fail",
            "From the last reply: [ ] fix the date column",
            "From the last reply: TODO: check the empty case",
        ]);
        expect(draft.markdown).toContain("- Resume: `cd '/work/app' && claude --resume sess-1234-abcd`");
        expect(draft.markdown).toContain("- **#4** Now add the tests");
        expect(draft.markdown).toContain("Ran 4 commands · Read 1 file · Changed 1 file · 2 failed");
    });

    test("an Esc marker or a task result is not one of the last N prompts", () => {
        const turns = [
            ...session(),
            user("p4", "[Request interrupted by user]", 90),
            user("p5", "and deploy it", 91),
            user("p6", "[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>x</task-notification>", 95),
        ];
        const range = selectRange(turns, { last: 2 });

        expect(range.prompts).toEqual([3, 6]);
        expect(range.end).toBe(turns.length);
        expect(composeHandoff({ turns, meta, range: { last: 1 } }).openItems[0]).toBe(
            'Answer the last prompt, which has no reply yet: "and deploy it"'
        );
    });

    test("a teammate message or task notification is never the goal: the user's last own prompt is", () => {
        const turns = [
            ...session(),
            user(
                "p4",
                'Another Claude session sent a message:\n<teammate-message teammate_id="peer">done</teammate-message>',
                90
            ),
            user("p5", "[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>x</task-notification>", 95),
        ];
        const draft = composeHandoff({ turns, meta, range: { last: 2 } });

        expect(draft.goal).toBe("Now add the tests");
    });

    test("commits and an unanswered last prompt are reported", () => {
        const turns = [...session().slice(0, 2), user("p9", "and deploy it", 90)];
        const draft = composeHandoff({ turns, meta, range: { from: 1, to: 3 } });

        expect(draft.commits).toEqual([{ sha: "1a2b3c4d", branch: "feat/export", subject: "add export" }]);
        expect(draft.markdown).toContain("`1a2b3c4d` add export (feat/export)");
        expect(draft.openItems[0]).toBe('Answer the last prompt, which has no reply yet: "and deploy it"');
    });
});
describe("handoff gist", () => {
    test("a dot inside a code span ends no sentence, and nothing before the cut is dropped", () => {
        const reply =
            "[92%] The export tile links to `/docs/v1.2/export.html` in `web-app`. It reads `config.json` first. Then it renders.";
        expect(gist(reply)).toBe(
            "[92%] The export tile links to `/docs/v1.2/export.html` in `web-app`. It reads `config.json` first."
        );
    });

    test("a span opened by two backticks ends at two, so a single backtick and a dot inside it end nothing", () => {
        expect(gist("Used ``a` . b`` safely. Next task. Third one.")).toBe("Used ``a` . b`` safely. Next task.");
        expect(gist("Ran `a.b` and `c`. Done. More.")).toBe("Ran `a.b` and `c`. Done.");
    });

    test("a dot in a file name or a URL outside code is not a sentence end either", () => {
        expect(gist("See excerpts.ts:50 and https://x.dev/a.b for the cause. Fixed. Also more.")).toBe(
            "See excerpts.ts:50 and https://x.dev/a.b for the cause. Fixed."
        );
    });

    test("a reply with a single sentence end keeps the unpunctuated text after it", () => {
        expect(gist("Implemented the fix. Tests still need running")).toBe(
            "Implemented the fix. Tests still need running"
        );
        expect(gist("Implemented the fix.")).toBe("Implemented the fix.");
        expect(gist("Nothing was run. Check `a.b` next")).toBe("Nothing was run. Check `a.b` next");
        expect(gist(`${"Word ".repeat(10)}done. Open`, 30)).toHaveLength(30);
    });
});

describe("handoff inline code", () => {
    test("the fence outgrows every backtick run inside, so transcript text never closes it", () => {
        expect(code("plain")).toBe("`plain`");
        expect(code("a `b` c")).toBe("``a `b` c``");
        expect(code("x ``y`` z")).toBe("```x ``y`` z```");
        expect(code("`tick")).toBe("`` `tick ``");
    });
});

describe("saveHandoff", () => {
    test("names the file with the full session id and never replaces an earlier draft of the same range", () => {
        const dir = mkdtempSync(join(tmpdir(), "hub-handoff-"));
        const draft = composeHandoff({
            turns: [user("p1", "Ship the report", 0), assistant("r1", 5, { text: "Started." })],
            meta: { sessionId: "sess-1234-abcd", provider: "claude" as const },
            range: { last: 1 },
        });
        const first = saveHandoff({ ...draft, sessionId: "sess-1234-abcd", provider: "claude" }, dir);
        const second = saveHandoff({ ...draft, sessionId: "sess-1234-abcd", provider: "claude" }, dir);

        expect(first).toEndWith("handoff-sess-1234-abcd-p1-1.md");
        expect(second).toEndWith("handoff-sess-1234-abcd-p1-1-2.md");
        expect(readFileSync(first, "utf8")).toBe(draft.markdown);
    });

    test("a session id with path separators stays one file name inside the folder", () => {
        const dir = mkdtempSync(join(tmpdir(), "hub-handoff-"));
        const draft = composeHandoff({
            turns: [user("p1", "Ship the report", 0)],
            meta: { sessionId: "../../escape", provider: "claude" as const },
            range: { last: 1 },
        });
        const path = saveHandoff({ ...draft, sessionId: "../../escape", provider: "claude" }, dir);

        expect(dirname(path)).toBe(resolve(dir));
        expect(path).toEndWith("handoff-.._.._escape-p1-1.md");
    });

    test("two composers that both pick a name before either writes get different names", () => {
        const dir = mkdtempSync(join(tmpdir(), "hub-handoff-"));
        const first = reserveHandoffPath(dir, "handoff-sess-1-p1-2");
        const second = reserveHandoffPath(dir, "handoff-sess-1-p1-2");

        expect(first).toEndWith("handoff-sess-1-p1-2.md");
        expect(second).toEndWith("handoff-sess-1-p1-2-2.md");
    });
});

describe("insights cache identity", () => {
    const STAMP = new Date("2026-09-20T12:00:00.000Z");

    function transcript(dir: string, name: string, text: string): string {
        const path = join(dir, name);
        writeFileSync(path, text);
        utimesSync(path, STAMP, STAMP);
        return path;
    }

    function resolved(provider: ResolvedTranscript["provider"], filePath: string): ResolvedTranscript {
        return { provider, source: "native", sessionId: "sess-1", filePath };
    }

    test("another provider's transcript with the same session id, size and mtime gets its own entry", () => {
        const dir = mkdtempSync(join(tmpdir(), "hub-insights-"));
        const claude = transcript(dir, "claude.jsonl", "aaaa\n");
        const codex = transcript(dir, "codex.jsonl", "bbbb\n");

        expect(statSync(claude).size).toBe(statSync(codex).size);
        expect(statSync(claude).mtimeMs).toBe(statSync(codex).mtimeMs);
        expect(insightsCacheKey(resolved("claude", claude))).not.toBe(insightsCacheKey(resolved("codex", codex)));
        expect(insightsCacheKey(resolved("codex", claude))).not.toBe(insightsCacheKey(resolved("claude", claude)));
        expect(insightsCacheKey(resolved("claude", claude))).toBe(insightsCacheKey(resolved("claude", claude)));
    });

    test("an entry cached before Claude's fast-tier rates (v3) or before priceUsage (v4) misses, so its costs are computed again", () => {
        const dir = mkdtempSync(join(tmpdir(), "hub-insights-"));
        const key = insightsCacheKey(resolved("claude", transcript(dir, "session.jsonl", "aaaa\n")));

        expect(key.endsWith("-v6.json")).toBe(true);
        expect(key.endsWith("-v5.json")).toBe(false);
        expect(key.endsWith("-v4.json")).toBe(false);
        expect(key.endsWith("-v3.json")).toBe(false);
    });

    test("a moved file, or a same-sized file put in its place with the same mtime, misses the old entry", () => {
        const dir = mkdtempSync(join(tmpdir(), "hub-insights-"));
        const path = transcript(dir, "session.jsonl", "aaaa\n");
        const before = insightsCacheKey(resolved("claude", path));
        const moved = join(dir, "moved.jsonl");
        renameSync(path, moved);

        expect(insightsCacheKey(resolved("claude", moved))).not.toBe(before);

        renameSync(transcript(dir, "next.jsonl", "bbbb\n"), path);
        utimesSync(path, STAMP, STAMP);

        expect(insightsCacheKey(resolved("claude", path))).not.toBe(before);
    });

    test("a cached entry serves only the provider and file it was computed from", () => {
        const current = resolved("claude", "/t/claude.jsonl");

        expect(
            cachedInsightsFit({ provider: "claude", sessionId: "sess-1", filePath: "/t/claude.jsonl" }, current)
        ).toBe(true);
        expect(
            cachedInsightsFit({ provider: "codex", sessionId: "sess-1", filePath: "/t/claude.jsonl" }, current)
        ).toBe(false);
        expect(cachedInsightsFit({ provider: "claude", sessionId: "sess-1", filePath: "/t/old.jsonl" }, current)).toBe(
            false
        );
    });
});
describe("postSessionHandoff", () => {
    function draft(openItems: string[]) {
        return {
            ...composeHandoff({
                turns: [user("p1", "Ship the report", 0), assistant("r1", 5, { text: "Started." })],
                meta: { sessionId: "sess-9", provider: "claude" as const },
                range: { last: 1 },
            }),
            openItems,
            sessionId: "sess-9",
            provider: "claude",
        };
    }

    function store() {
        const dir = mkdtempSync(join(tmpdir(), "hub-handoff-"));
        return { base: join(dir, "log"), dbPath: join(dir, "qa.db") };
    }

    test("the hub posts as the human owner in the session's folder, one task per open item", () => {
        const response = postSessionHandoff(draft(["Fix the date column", "Answer the last prompt"]), {
            owner: true,
            cwd: "/work/app",
            branch: "feat/report",
            store: store(),
        });

        expect(response.handoff.title).toBe("Continue: Ship the report");
        expect(response.handoff.tasks.map((task) => task.text)).toEqual([
            "Fix the date column",
            "Answer the last prompt",
        ]);
        expect(response.handoff.description).toContain("## Open items");
        expect(response.handoff.refs).toEqual(["sess-9"]);
        expect(response.handoff.postedByContext.agent).toBe("human");
        expect(response.handoff.postedByContext.cwd).toBe("/work/app");
    });

    test("a draft with nothing open still posts one task to continue", () => {
        const response = postSessionHandoff(draft([]), { owner: true, store: store() });

        expect(response.handoff.tasks).toHaveLength(1);
        expect(response.handoff.tasks[0]?.text).toContain("Continue");
    });
});

describe("the second read of a native session file (each reader's scanInsights)", () => {
    const line = (record: Record<string, unknown>) => SafeJSON.stringify(record, { strict: true }) ?? "";

    test("Claude's file adds per-call usage, Codex's the session model, and Grok's is not read again", () => {
        const claude = resolveHistoryProvider("claude").reader.scanInsights;
        const claudeText = line({
            type: "assistant",
            uuid: "a1",
            timestamp: iso(1),
            cwd: "/work/app",
            message: { id: "m1", model: "claude-x", usage: { input_tokens: 10, output_tokens: 5 }, content: [] },
        });
        expect(claude?.(claudeText).native?.calls.map((call) => call.messageId)).toEqual(["m1"]);
        expect(claude?.(claudeText).defaultModel).toBeNull();

        const codex = resolveHistoryProvider("codex").reader.scanInsights;
        expect(codex?.(line({ type: "turn_context", payload: { model: "gpt-5.5" } }))).toEqual({
            native: null,
            defaultModel: "gpt-5.5",
        });

        expect(resolveHistoryProvider("grok").reader.scanInsights).toBeNull();
    });
});
