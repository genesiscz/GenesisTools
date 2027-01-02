import { describe, expect, it } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveHistoryProvider } from "@genesiscz/utils/agent-sessions/provider";
import { claudeTurnState } from "@genesiscz/utils/agent-sessions/readers/claude-turn-state";
import { codexHoldsTurn, codexTurnState } from "@genesiscz/utils/agent-sessions/readers/codex-turn-state";
import { grokHoldsTurn, grokTurnState } from "@genesiscz/utils/agent-sessions/readers/grok-turn-state";
import { compressBytes, SeekableZstdWriter } from "@genesiscz/utils/compress/zstd";
import { SafeJSON } from "@genesiscz/utils/json";
import { readHead, readTailAt } from "./native-scan";
import { liveActivityOf, readTurnState, type TurnStateInput } from "./turn-state";
import { toolSummaryOf } from "./turn-state-core";

describe("provider-owned dialog facts", () => {
    it("lets every native reader describe its own dialog source", () => {
        expect(resolveHistoryProvider("claude").reader.dialog.eventLogPath("/tmp/session.jsonl")).toBeNull();
        expect(resolveHistoryProvider("codex").reader.dialog.eventLogPath("/tmp/session.jsonl")).toBeNull();
        const grok = resolveHistoryProvider("grok").reader.dialog;
        expect(grok.eventLogPath("/tmp/session/updates.jsonl")).toBe("/tmp/session/events.jsonl");
        expect(grok.openPermission([{ type: "permission_requested", tool_name: "run", ts: "t" }])).toEqual({
            tool: "run",
            at: "t",
        });
        expect(
            grok.openPermission([
                { type: "permission_requested", tool_name: "run", ts: "t" },
                { type: "permission_resolved", tool_name: "run" },
            ])
        ).toBeNull();
    });
});

const permission = (records: Record<string, unknown>[]) =>
    resolveHistoryProvider("grok").reader.dialog.openPermission(records);
const T0 = Date.parse("2026-10-08T12:00:00.000Z");
const iso = (offsetSec: number): string => new Date(T0 + offsetSec * 1000).toISOString();

function input(records: Record<string, unknown>[], nowOffsetSec: number, stallSec = 900): TurnStateInput {
    return { records, lastModified: T0, now: T0 + nowOffsetSec * 1000, stallTimeoutMs: stallSec * 1000 };
}

function claudeUser(sec: number, content: unknown = "do it"): Record<string, unknown> {
    return { type: "user", timestamp: iso(sec), message: { role: "user", content } };
}

function claudeAssistant(
    sec: number,
    blocks: unknown[],
    stopReason: string | null,
    id = "msg_1"
): Record<string, unknown> {
    return {
        type: "assistant",
        timestamp: iso(sec),
        message: { id, role: "assistant", content: blocks, stop_reason: stopReason },
    };
}

describe("claudeTurnState", () => {
    it("reads a request the API refused (a usage limit) as an ended turn with its error, not as a stall", () => {
        const refused = {
            ...claudeAssistant(5, [{ type: "text", text: "You've hit your 5-hour limit" }], "stop_sequence"),
            isApiErrorMessage: true,
            error: "rate_limit",
        };
        const snap = claudeTurnState(input([claudeUser(0), refused], 3600));

        expect(snap.state).toBe("AWAITING-INPUT");
        expect(snap.turnEnded).toBe(true);
        expect(snap.turnError).toBe("rate_limit: You've hit your 5-hour limit");
        // The control: a reply that finished carries no error.
        expect(claudeTurnState(input([claudeUser(0), claudeAssistant(5, [], "end_turn")], 3600)).turnError).toBeNull();
    });

    it("is RUNNING while the last record is a tool call", () => {
        const snap = claudeTurnState(
            input([claudeUser(0), claudeAssistant(5, [{ type: "tool_use", name: "Bash", input: {} }], "tool_use")], 10)
        );

        expect(snap.state).toBe("RUNNING");
    });

    it("ends the turn on end_turn and returns the whole last message across its records", () => {
        const snap = claudeTurnState(
            input(
                [
                    claudeUser(0),
                    claudeAssistant(5, [{ type: "text", text: "first part" }], null, "msg_2"),
                    claudeAssistant(6, [{ type: "text", text: "second part" }], "end_turn", "msg_2"),
                    { type: "system", timestamp: iso(7), subtype: "bookkeeping" },
                ],
                30
            )
        );

        expect(snap.state).toBe("AWAITING-INPUT");
        expect(snap.lastText).toBe("first part\nsecond part");
        expect(snap.asksQuestion).toBe(false);
        expect(snap.lastEventAt).toBe(T0 + 6000);
    });

    it("an idle compaction opens no turn: the turn that ended before it stays ended", () => {
        const snap = claudeTurnState(
            input(
                [
                    claudeUser(0),
                    claudeAssistant(5, [{ type: "text", text: "done" }], "end_turn", "msg_a"),
                    { type: "system", timestamp: iso(60), subtype: "compact_boundary" },
                    {
                        ...claudeUser(60, "This session is being continued from a previous conversation"),
                        isCompactSummary: true,
                    },
                ],
                90
            )
        );

        expect(snap.turnStartedAt).toBe(T0);
        expect(snap.state).not.toBe("RUNNING");
        expect(snap.state).not.toBe("STALLED");
    });

    it("an idle compaction after an interrupt leaves the interrupted turn ended", () => {
        const snap = claudeTurnState(
            input(
                [
                    claudeUser(0),
                    claudeAssistant(5, [{ type: "tool_use", id: "t1", name: "Bash", input: {} }], "tool_use", "msg_a"),
                    claudeUser(6, "[Request interrupted by user for tool use]"),
                    { type: "system", timestamp: iso(60), subtype: "compact_boundary" },
                    {
                        ...claudeUser(60, "This session is being continued from a previous conversation"),
                        isCompactSummary: true,
                    },
                ],
                90
            )
        );

        expect(snap.state).not.toBe("RUNNING");
        expect(snap.state).not.toBe("STALLED");
    });

    it("a /rename opens no turn, and does not end one that runs", () => {
        const renamed = {
            ...claudeUser(
                60,
                '<system-reminder>\nThe user named this session "work". This may indicate the session\'s focus or intent.\n</system-reminder>'
            ),
            isMeta: true,
        };
        const ended = claudeAssistant(5, [{ type: "text", text: "done" }], "end_turn", "msg_a");
        const working = claudeAssistant(
            5,
            [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
            "tool_use",
            "msg_a"
        );
        const idle = claudeTurnState(input([claudeUser(0), ended, renamed], 90));

        expect(idle.state).toBe("AWAITING-INPUT");
        expect(idle.lastText).toBe("done");
        expect(claudeTurnState(input([claudeUser(0), working, renamed], 90)).state).toBe("RUNNING");
        // Another hidden row can start a turn, so it still counts.
        const hidden = { ...claudeUser(60, "Continue from where you left off."), isMeta: true };
        expect(claudeTurnState(input([claudeUser(0), ended, hidden], 90)).state).toBe("RUNNING");
    });

    it("keeps an earlier message out of the last message text", () => {
        const snap = claudeTurnState(
            input(
                [
                    claudeUser(0),
                    claudeAssistant(2, [{ type: "text", text: "old narration" }], "tool_use", "msg_a"),
                    claudeUser(3, [{ type: "tool_result", content: "ok" }]),
                    claudeAssistant(5, [{ type: "text", text: "the answer" }], "end_turn", "msg_b"),
                ],
                30
            )
        );

        expect(snap.lastText).toBe("the answer");
    });

    it("flags a turn that ended on AskUserQuestion", () => {
        const snap = claudeTurnState(
            input(
                [
                    claudeUser(0),
                    claudeAssistant(
                        5,
                        [
                            { type: "text", text: "Which one?" },
                            { type: "tool_use", name: "AskUserQuestion", input: { questions: [] } },
                        ],
                        "tool_use"
                    ),
                ],
                30
            )
        );

        expect(snap.state).toBe("AWAITING-INPUT");
        expect(snap.asksQuestion).toBe(true);
        expect(snap.lastText).toBe("Which one?");
    });

    it("reports STALLED after the silence limit, but never for a finished turn", () => {
        const running = [
            claudeUser(0),
            claudeAssistant(5, [{ type: "tool_use", name: "Bash", input: {} }], "tool_use"),
        ];
        const finished = [claudeUser(0), claudeAssistant(5, [{ type: "text", text: "done" }], "end_turn")];

        expect(claudeTurnState(input(running, 2000)).state).toBe("STALLED");
        expect(claudeTurnState(input(finished, 2000)).state).toBe("AWAITING-INPUT");
    });

    it("ends the turn when the user pressed Esc, also mid tool call, and never calls it a stall", () => {
        const interrupt = (text: string) => claudeUser(9, [{ type: "text", text }]);
        const running = [
            claudeUser(0),
            claudeAssistant(5, [{ type: "tool_use", name: "Bash", input: {} }], "tool_use"),
        ];
        const plain = claudeTurnState(input([...running, interrupt("[Request interrupted by user]")], 2000));
        const tool = claudeTurnState(input([...running, interrupt("[Request interrupted by user for tool use]")], 30));

        expect(plain.state).toBe("AWAITING-INPUT");
        expect(plain.interrupted).toBe(true);
        expect(tool.state).toBe("AWAITING-INPUT");
        expect(tool.lastEventAt).toBe(T0 + 9000);
    });

    it("does not call an ordinary prompt an interrupt", () => {
        const snap = claudeTurnState(input([claudeUser(0, "please [Request interrupted by user] quote")], 10));

        expect(snap.state).toBe("RUNNING");
        expect(snap.interrupted).toBe(false);
    });

    it("never stalls when the limit is infinite", () => {
        const running = [
            claudeUser(0),
            claudeAssistant(5, [{ type: "tool_use", name: "Bash", input: {} }], "tool_use"),
        ];
        const snap = claudeTurnState({ ...input(running, 100000), stallTimeoutMs: Number.POSITIVE_INFINITY });

        expect(snap.state).toBe("RUNNING");
    });
});

function grokLine(sec: number, sessionUpdate: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const seconds = Math.floor(T0 / 1000) + sec;

    return { timestamp: seconds, method: "_x.ai/session/update", params: { update: { sessionUpdate, ...extra } } };
}

describe("grokTurnState", () => {
    it("is RUNNING while tool calls arrive and ignores hook records", () => {
        const snap = grokTurnState(
            input(
                [
                    grokLine(0, "user_message_chunk", { content: { type: "text", text: "go" } }),
                    grokLine(2, "tool_call"),
                    grokLine(3, "hook_execution"),
                ],
                10
            )
        );

        expect(snap.state).toBe("RUNNING");
        expect(snap.lastEventAt).toBe(T0 + 2000);
    });

    it("ends the turn on turn_completed and joins the message chunks after the last tool call", () => {
        const snap = grokTurnState(
            input(
                [
                    grokLine(0, "user_message_chunk", { content: { type: "text", text: "go" } }),
                    grokLine(1, "agent_message_chunk", { content: { type: "text", text: "narration" } }),
                    grokLine(2, "tool_call"),
                    grokLine(3, "agent_message_chunk", { content: { type: "text", text: "All " } }),
                    grokLine(4, "agent_message_chunk", { content: { type: "text", text: "done." } }),
                    grokLine(5, "turn_completed", { stop_reason: "end_turn" }),
                    grokLine(5, "hook_execution"),
                ],
                60
            )
        );

        expect(snap.state).toBe("AWAITING-INPUT");
        expect(snap.lastText).toBe("All done.");
        expect(snap.lastEventAt).toBe(T0 + 5000);
    });
});

function codexLine(sec: number, type: string, payload: Record<string, unknown>): Record<string, unknown> {
    return { timestamp: iso(sec), type, payload };
}

describe("codexTurnState", () => {
    it("is RUNNING after task_started and AWAITING-INPUT after task_complete, with its last message", () => {
        const running = codexTurnState(
            input(
                [
                    codexLine(0, "event_msg", { type: "task_started" }),
                    codexLine(2, "response_item", { type: "reasoning" }),
                ],
                5
            )
        );
        const finished = codexTurnState(
            input(
                [
                    codexLine(0, "event_msg", { type: "task_started" }),
                    codexLine(4, "event_msg", { type: "task_complete", last_agent_message: "Shipped." }),
                    codexLine(4, "event_msg", { type: "token_count" }),
                ],
                60
            )
        );

        expect(running.state).toBe("RUNNING");
        expect(finished.state).toBe("AWAITING-INPUT");
        expect(finished.lastText).toBe("Shipped.");
        expect(finished.lastEventAt).toBe(T0 + 4000);
    });

    it("carries the error a turn ended with, and the next turn clears it", () => {
        const failed = [
            codexLine(0, "event_msg", { type: "task_started" }),
            codexLine(1, "event_msg", {
                type: "task_complete",
                last_agent_message: null,
                error: { message: "Error running remote compaction" },
            }),
        ];
        const ended = codexTurnState(input(failed, 60));
        const next = codexTurnState(
            input(
                [
                    ...failed,
                    codexLine(2, "event_msg", { type: "task_started" }),
                    codexLine(3, "event_msg", { type: "task_complete", last_agent_message: "Shipped." }),
                ],
                60
            )
        );

        expect(ended.state).toBe("AWAITING-INPUT");
        expect(ended.turnError).toBe("Error running remote compaction");
        expect(next.turnError).toBeNull();
        expect(next.lastText).toBe("Shipped.");
    });

    it("stays finished through settings bookkeeping, and only a record of a new turn reopens it", () => {
        const done = [
            codexLine(0, "event_msg", { type: "task_started" }),
            codexLine(4, "event_msg", { type: "task_complete", last_agent_message: "Shipped." }),
            codexLine(5, "event_msg", { type: "thread_settings_applied", thread_settings: { service_tier: null } }),
            codexLine(5, "event_msg", { type: "token_count" }),
        ];
        const settled = codexTurnState(input(done, 60));
        const reopened = codexTurnState(input([...done, codexLine(6, "event_msg", { type: "task_started" })], 8));
        const prompted = codexTurnState(
            input([...done, codexLine(6, "response_item", { type: "message", role: "user" })], 8)
        );

        expect(settled.state).toBe("AWAITING-INPUT");
        expect(settled.lastEventAt).toBe(T0 + 4000);
        expect(reopened.state).toBe("RUNNING");
        expect(prompted.state).toBe("RUNNING");
    });
});

describe("holdsTurn", () => {
    it("counts only the records each reader reads as a turn, never the bookkeeping after one", () => {
        const tokens = { type: "event_msg", payload: { type: "token_count" } };
        const settings = { type: "turn_context", payload: { cwd: "/fixture" } };
        expect(codexHoldsTurn([tokens, settings])).toBe(false);
        expect(codexHoldsTurn([{ type: "event_msg", payload: { type: "task_complete" } }, tokens])).toBe(true);
        expect(codexHoldsTurn([{ type: "response_item", payload: { type: "message" } }])).toBe(true);

        const hook = { params: { update: { sessionUpdate: "hook_completed" } } };
        expect(grokHoldsTurn([hook])).toBe(false);
        expect(grokHoldsTurn([hook, { params: { update: { sessionUpdate: "turn_completed" } } }])).toBe(true);
    });
});

describe("turnStartedAt", () => {
    it("is the record that opened the newest turn, for every provider", () => {
        const claude = claudeTurnState(
            input(
                [
                    claudeUser(0, "first"),
                    claudeAssistant(1, [{ type: "text", text: "ok" }], "end_turn", "m1"),
                    claudeUser(10, "second"),
                    claudeAssistant(11, [{ type: "tool_use", id: "t1", name: "Bash", input: {} }], "tool_use", "m2"),
                    claudeUser(12, [{ type: "tool_result", tool_use_id: "t1", content: "done" }]),
                    { ...claudeUser(13, "<command>"), isMeta: true },
                ],
                20
            )
        );
        expect(claude.turnStartedAt).toBe(T0 + 10_000);

        const codex = codexTurnState(
            input(
                [
                    codexLine(0, "event_msg", { type: "task_started" }),
                    codexLine(4, "event_msg", { type: "task_complete", last_agent_message: "One." }),
                    codexLine(9, "event_msg", { type: "task_started" }),
                    codexLine(12, "event_msg", { type: "task_complete", last_agent_message: "Two." }),
                ],
                20
            )
        );
        expect(codex.turnStartedAt).toBe(T0 + 9000);

        const grok = grokTurnState(
            input(
                [
                    grokLine(0, "user_message_chunk", { content: { type: "text", text: "go" } }),
                    grokLine(1, "turn_completed", { stop_reason: "end_turn" }),
                    grokLine(5, "user_message_chunk", { content: { type: "text", text: "again " } }),
                    grokLine(6, "user_message_chunk", { content: { type: "text", text: "please" } }),
                    grokLine(7, "turn_completed", { stop_reason: "end_turn" }),
                ],
                20
            )
        );
        expect(grok.turnStartedAt).toBe(T0 + 5000);
        expect(codex.turnStartOffset).toBeUndefined();
        expect(
            codexTurnState(input([codexLine(2, "response_item", { type: "reasoning" })], 5)).turnStartedAt
        ).toBeNull();
    });
});

describe("readTurnState", () => {
    it("reads a real file's tail, and returns null for an empty or missing one", () => {
        const dir = mkdtempSync(join(tmpdir(), "turn-state-"));
        const file = join(dir, "s.jsonl");
        const lines = [claudeUser(0), claudeAssistant(5, [{ type: "text", text: "hi" }], "end_turn")];
        writeFileSync(file, `${lines.map((line) => SafeJSON.stringify(line)).join("\n")}\n`);
        const empty = join(dir, "empty.jsonl");
        writeFileSync(empty, "");

        const snap = readTurnState("claude", file, { stallTimeoutMs: 900_000 });

        expect(snap?.state).toBe("AWAITING-INPUT");
        expect(snap?.lastText).toBe("hi");
        expect(snap?.tailStartOffset).toBe(0);
        expect(snap?.earliestTailEventAt).toBe(T0);
        expect(readTurnState("claude", empty, { stallTimeoutMs: 900_000 })).toBeNull();
        expect(readTurnState("claude", join(dir, "missing.jsonl"), { stallTimeoutMs: 900_000 })).toBeNull();
    });

    it("a finished turn under more bookkeeping than one tail holds still reads as finished", () => {
        const dir = mkdtempSync(join(tmpdir(), "turn-state-"));
        const file = join(dir, "idle.jsonl");
        const turn = [claudeUser(0), claudeAssistant(5, [{ type: "text", text: "done" }], "end_turn")];
        // What a session idle for days collects after its last reply: a notice per plugin reload.
        const notice = { type: "system", subtype: "informational", timestamp: iso(60), content: "x".repeat(1000) };
        const notices = Array.from({ length: 320 }, () => notice);
        writeFileSync(file, `${[...turn, ...notices].map((line) => SafeJSON.stringify(line)).join("\n")}\n`);

        const snap = readTurnState("claude", file, { stallTimeoutMs: 900_000 });

        expect(snap?.state).toBe("AWAITING-INPUT");
        expect(snap?.turnEnded).toBe(true);
        expect(snap?.lastText).toBe("done");
    });

    it("gives a Grok turn the byte offset its opening record starts at, so a repeated prompt in one second is told apart", () => {
        const dir = mkdtempSync(join(tmpdir(), "turn-state-"));
        const file = join(dir, "grok.jsonl");
        const text = (value: string) => ({ content: { type: "text", text: value } });
        // The same prompt twice in one whole second; a multi-byte reply in between shifts bytes from characters.
        const first = [
            grokLine(0, "user_message_chunk", text("continue")),
            grokLine(0, "agent_message_chunk", text("ok — žluťoučký kůň")),
            grokLine(0, "turn_completed", { stop_reason: "end_turn" }),
        ]
            .map((line) => `${SafeJSON.stringify(line)}\n`)
            .join("");
        writeFileSync(file, first);
        const before = statSync(file).size;
        const firstTurn = readTurnState("grok", file, { stallTimeoutMs: 900_000 });

        appendFileSync(file, `${SafeJSON.stringify(grokLine(0, "user_message_chunk", text("continue")))}\n`);
        const secondTurn = readTurnState("grok", file, { stallTimeoutMs: 900_000 });

        expect(firstTurn?.turnStartOffset).toBe(0);
        expect(secondTurn?.turnStartedAt).toBe(firstTurn?.turnStartedAt ?? -1);
        expect(secondTurn?.turnStartOffset).toBe(before);
    });

    it("keeps a Grok turn's byte offset exact past a line that holds invalid UTF-8", () => {
        const dir = mkdtempSync(join(tmpdir(), "turn-state-"));
        const file = join(dir, "grok.jsonl");
        const text = (value: string) => ({ content: { type: "text", text: value } });
        const first = [
            grokLine(0, "user_message_chunk", text("first")),
            grokLine(0, "agent_message_chunk", text("ok")),
            grokLine(0, "turn_completed", { stop_reason: "end_turn" }),
        ]
            .map((line) => `${SafeJSON.stringify(line)}\n`)
            .join("");
        writeFileSync(file, first);
        // Two bytes that are not UTF-8: decoded, each becomes a three-byte replacement character.
        appendFileSync(file, Buffer.from([0xff, 0xfe, 0x41, 0x0a]));
        const before = statSync(file).size;
        appendFileSync(file, `${SafeJSON.stringify(grokLine(1, "user_message_chunk", text("second")))}\n`);
        expect(readTurnState("grok", file, { stallTimeoutMs: 900_000 })?.turnStartOffset).toBe(before);
    });

    it("reads a compressed Codex rollout (.jsonl.zst) from its content, and a closed one is FINISHED, never RUNNING", () => {
        const dir = mkdtempSync(join(tmpdir(), "turn-state-"));
        const plain = join(dir, "rollout-fixture.jsonl");
        const lines = [
            codexLine(0, "event_msg", { type: "task_started" }),
            codexLine(4, "event_msg", { type: "task_complete", last_agent_message: "Shipped." }),
            codexLine(5, "event_msg", { type: "task_started" }),
            codexLine(6, "response_item", { type: "reasoning" }),
        ];
        writeFileSync(plain, `${lines.map((line) => SafeJSON.stringify(line)).join("\n")}\n`);
        const zst = `${plain}.zst`;
        writeFileSync(zst, compressBytes(readFileSync(plain)));
        // Just written, mid-turn: the plain file reads as running, as a live rollout would.
        const options = { now: Date.now(), stallTimeoutMs: 900_000 };
        const live = readTurnState("codex", plain, options);
        const closed = readTurnState("codex", zst, options);

        expect(live?.state).toBe("RUNNING");
        expect(closed?.state).toBe("FINISHED");
        expect(closed?.turnStartedAt).toBe(live?.turnStartedAt ?? -1);
        expect(closed?.lastText).toBe(live?.lastText ?? "-");
        expect(closed?.tailStartOffset).toBe(0);

        // A turn that ended waits at the prompt in a live session; nobody waits at a closed one.
        const ended = join(dir, "ended.jsonl.zst");
        writeFileSync(
            ended,
            compressBytes(
                `${lines
                    .slice(0, 2)
                    .map((line) => SafeJSON.stringify(line))
                    .join("\n")}\n`
            )
        );
        const endedState = readTurnState("codex", ended, options);
        expect(endedState?.state).toBe("FINISHED");
        expect(endedState?.lastText).toBe("Shipped.");
    });

    it("cuts a .zst tail and head at the same content offsets as the plain file, across seekable frames too", async () => {
        const dir = mkdtempSync(join(tmpdir(), "turn-state-"));
        const plain = join(dir, "rollout-fixture.jsonl");
        const text = Array.from({ length: 200 }, (_, i) => `{"n":${i},"text":"${"é".repeat(i % 13)}"}\n`).join("");
        writeFileSync(plain, text);
        const single = `${plain}.zst`;
        writeFileSync(single, compressBytes(text));
        const framed = join(dir, "framed.jsonl.zst");
        const parts: Uint8Array[] = [];
        const writer = new SeekableZstdWriter({ write: (bytes) => parts.push(bytes), frameBytes: 256 });
        await writer.push(Buffer.from(text));
        const stats = await writer.finish();
        writeFileSync(framed, Buffer.concat(parts));

        expect(stats.frames).toBeGreaterThan(4);
        for (const zst of [single, framed]) {
            for (const bytes of [1, 100, 700, text.length + 10]) {
                expect(readTailAt(zst, bytes)).toEqual(readTailAt(plain, bytes));
                expect(readHead(zst, bytes)).toEqual(readHead(plain, bytes));
            }
        }
    });
});

const INFINITE = Number.POSITIVE_INFINITY;

function bash(id: string, input: Record<string, unknown>): Record<string, unknown> {
    return { type: "tool_use", id, name: "Bash", input };
}

function claudeResult(sec: number, toolUseId: string): Record<string, unknown> {
    return claudeUser(sec, [{ type: "tool_result", tool_use_id: toolUseId, content: "ok" }]);
}

describe("open tool calls and the live activity", () => {
    it("Claude: a call without its result runs, its description first; the result turns it back into thinking", () => {
        const call = claudeAssistant(
            5,
            [bash("t1", { command: "bun test", description: "Run the tests" })],
            "tool_use"
        );
        const running = claudeTurnState(input([claudeUser(0), call], 20, INFINITE));

        expect(running.openTools).toEqual([{ id: "t1", name: "Bash", summary: "Run the tests", startedAt: T0 + 5000 }]);
        expect(liveActivityOf(running)).toMatchObject({
            phase: "tool",
            since: T0 + 5000,
            turnStartedAt: T0,
            openTools: 1,
            stalled: false,
        });

        const answered = claudeTurnState(input([claudeUser(0), call, claudeResult(9, "t1")], 20, INFINITE));
        expect(answered.openTools).toEqual([]);
        expect(liveActivityOf(answered)).toMatchObject({ phase: "thinking", since: T0 + 9000, tool: null });
    });

    it("thinking counts from the result or prompt that handed the turn back, not from each record the model writes", () => {
        const call = claudeAssistant(5, [bash("t1", { command: "ls" })], "tool_use");
        const text = claudeAssistant(14, [{ type: "text", text: "now let me look" }], null, "msg_2");
        const snap = claudeTurnState(input([claudeUser(0), call, claudeResult(9, "t1"), text], 20, INFINITE));
        expect(liveActivityOf(snap)).toMatchObject({ phase: "thinking", since: T0 + 9000, lastEventAt: T0 + 14_000 });

        const prompt = claudeTurnState(input([claudeUser(0), text], 20, INFINITE));
        expect(liveActivityOf(prompt).since).toBe(T0);

        const shell = codexLine(3, "response_item", {
            type: "function_call",
            name: "shell",
            call_id: "f1",
            arguments: "{}",
        });
        const output = codexLine(7, "response_item", { type: "function_call_output", call_id: "f1" });
        const reasoning = codexLine(12, "response_item", { type: "reasoning" });
        const codex = codexTurnState(
            input([codexLine(0, "event_msg", { type: "task_started" }), shell, output, reasoning], 20, INFINITE)
        );
        expect(liveActivityOf(codex).since).toBe(T0 + 7000);
    });

    it("Claude: parallel calls count, the oldest is named, and a new prompt forgets calls left open", () => {
        const calls = claudeAssistant(5, [bash("a", { command: "ls" }), bash("b", { command: "pwd" })], "tool_use");
        const both = claudeTurnState(input([claudeUser(0), calls], 20, INFINITE));
        expect(liveActivityOf(both)).toMatchObject({ phase: "tool", openTools: 2, tool: { id: "a", summary: "ls" } });

        const next = claudeTurnState(input([claudeUser(0), calls, claudeUser(30, "new task")], 40, INFINITE));
        expect(next.openTools).toEqual([]);
        expect(liveActivityOf(next).phase).toBe("thinking");
    });

    it("Claude: end_turn is idle, Esc is interrupted, and AskUserQuestion or ExitPlanMode wait for the user", () => {
        const done = claudeAssistant(6, [{ type: "text", text: "done" }], "end_turn");
        expect(liveActivityOf(claudeTurnState(input([claudeUser(0), done], 30, INFINITE))).phase).toBe("idle");
        expect(claudeTurnState(input([claudeUser(0), done], 30, INFINITE)).turnEnded).toBe(true);

        const call = claudeAssistant(5, [bash("t1", { command: "sleep 100" })], "tool_use");
        const working = claudeTurnState(input([claudeUser(0), call], 30, INFINITE));
        expect(working.turnEnded).toBe(false);
        expect(working.openTools[0]?.waits).toBeUndefined();
        const esc = claudeUser(8, [{ type: "text", text: "[Request interrupted by user for tool use]" }]);
        const stopped = claudeTurnState(input([claudeUser(0), call, esc], 30, INFINITE));
        expect(liveActivityOf(stopped)).toMatchObject({ phase: "interrupted", openTools: 0, tool: null });

        const ask = claudeAssistant(
            5,
            [{ type: "tool_use", id: "q1", name: "AskUserQuestion", input: { questions: [{ question: "Ship it?" }] } }],
            "tool_use"
        );
        expect(liveActivityOf(claudeTurnState(input([claudeUser(0), ask], 30, INFINITE)))).toMatchObject({
            phase: "waiting",
            question: "Ship it?",
            since: T0 + 5000,
        });

        const plan = claudeAssistant(5, [{ type: "tool_use", id: "p1", name: "ExitPlanMode", input: {} }], "tool_use");
        const planSnapshot = claudeTurnState(input([claudeUser(0), plan], 30, INFINITE));
        expect(liveActivityOf(planSnapshot)).toMatchObject({
            phase: "waiting",
            question: "Approve the plan?",
        });
        expect(liveActivityOf({ ...planSnapshot, question: "Ship it?" }).question).toBe("Approve the plan?");
        // The dialect marks the plan tool; the neutral phase reads only the mark, never the tool's name.
        expect(planSnapshot.openTools[0]?.waits).toBe("plan");
        const renamed = { ...planSnapshot.openTools[0], name: "SomeOtherPlanTool" };
        expect(liveActivityOf({ ...planSnapshot, openTools: [renamed] }).phase).toBe("waiting");
    });

    it("marks a running turn stalled only past the live limit", () => {
        const call = claudeAssistant(5, [bash("t1", { command: "make" })], "tool_use");
        const snap = claudeTurnState(input([claudeUser(0), call], 5, INFINITE));

        expect(liveActivityOf({ ...snap, silenceMs: 9 * 60_000 }).stalled).toBe(false);
        expect(liveActivityOf({ ...snap, silenceMs: 11 * 60_000 })).toMatchObject({ phase: "tool", stalled: true });
    });

    it("Grok: tool_call opens a call named by its tool, a terminal update closes it, turn_completed is idle", () => {
        const call = grokLine(2, "tool_call", {
            toolCallId: "c1",
            title: "run_terminal_command",
            rawInput: { command: "bun test" },
            _meta: { "x.ai/tool": { name: "run_terminal_command", kind: "execute" } },
        });
        const running = grokTurnState(input([grokLine(0, "user_message_chunk"), call], 10, INFINITE));
        expect(running.openTools).toEqual([
            { id: "c1", name: "run_terminal_command", summary: "bun test", startedAt: T0 + 2000 },
        ]);
        expect(liveActivityOf(running).phase).toBe("tool");

        const closed = grokLine(5, "tool_call_update", { toolCallId: "c1", status: "completed" });
        const after = grokTurnState(input([grokLine(0, "user_message_chunk"), call, closed], 10, INFINITE));
        expect(liveActivityOf(after).phase).toBe("thinking");

        const ended = grokTurnState(
            input([grokLine(0, "user_message_chunk"), call, closed, grokLine(6, "turn_completed")], 10, INFINITE)
        );
        expect(liveActivityOf(ended).phase).toBe("idle");
    });

    it("Grok: a call whose first record has only its name takes the summary from a later update", () => {
        const call = grokLine(2, "tool_call", { toolCallId: "c1", title: "read_file" });
        const update = grokLine(3, "tool_call_update", { toolCallId: "c1", title: "Read `/tmp/a.txt`" });
        const snap = grokTurnState(input([grokLine(0, "user_message_chunk"), call, update], 10, INFINITE));

        expect(snap.openTools[0]).toMatchObject({ name: "read_file", summary: "Read `/tmp/a.txt`" });
    });

    it("Codex: an exec script names its command, a function call its argv, and an output closes each", () => {
        const exec = codexLine(2, "response_item", {
            type: "custom_tool_call",
            name: "exec",
            call_id: "x1",
            input: 'text(await tools.exec_command({cmd:"git status --short"}))',
        });
        const shell = codexLine(3, "response_item", {
            type: "function_call",
            name: "shell",
            call_id: "f1",
            arguments: SafeJSON.stringify({ command: ["/bin/zsh", "-lc", "ls -la"] }),
        });
        const started = codexLine(0, "event_msg", { type: "task_started" });
        const snap = codexTurnState(input([started, exec, shell], 10, INFINITE));

        expect(snap.openTools.map((call) => [call.name, call.summary])).toEqual([
            ["exec", "git status --short"],
            ["shell", "ls -la"],
        ]);
        expect(liveActivityOf(snap)).toMatchObject({ phase: "tool", openTools: 2, since: T0 + 2000 });

        const outputs = [
            codexLine(4, "response_item", { type: "custom_tool_call_output", call_id: "x1" }),
            codexLine(5, "response_item", { type: "function_call_output", call_id: "f1" }),
        ];
        expect(liveActivityOf(codexTurnState(input([started, exec, shell, ...outputs], 10, INFINITE))).phase).toBe(
            "thinking"
        );

        const complete = codexLine(6, "event_msg", { type: "task_complete", last_agent_message: "done" });
        const ended = codexTurnState(input([started, exec, shell, complete], 10, INFINITE));
        expect(ended.openTools).toEqual([]);
        expect(liveActivityOf(ended).phase).toBe("idle");
    });

    it("toolSummaryOf reads an object or its JSON text and keeps one short line", () => {
        expect(toolSummaryOf({ file_path: "/a/b.ts" })).toBe("/a/b.ts");
        expect(toolSummaryOf('{"pattern":"TODO"}')).toBe("TODO");
        expect(toolSummaryOf("plain\nsecond line")).toBe("plain");
        expect(toolSummaryOf({ command: "x".repeat(300) })).toHaveLength(160);
        expect(toolSummaryOf({ todos: [] })).toBe("");
    });
});

/** An `events.jsonl` line of Grok: ISO milliseconds, one flat record per event. */
function grokEvent(ms: number, type: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { ts: new Date(T0 + ms).toISOString(), type, ...extra };
}

describe("permission prompts and the question call", () => {
    // The shape of a real session (2026-09-10, folder names only): the call is written before the prompt, its
    // update only after the answer, and events.jsonl names the tool but carries no call id.
    const terminalCall = grokLine(4, "tool_call", {
        toolCallId: "call-0001-48",
        title: "run_terminal_command",
        rawInput: { command: "date", description: "Print the date" },
        _meta: { "x.ai/tool": { name: "run_terminal_command", kind: "execute" } },
    });
    const updates = [grokLine(0, "user_message_chunk", { content: { type: "text", text: "go" } }), terminalCall];
    const requested = [
        grokEvent(0, "turn_started"),
        grokEvent(3_841, "permission_requested", { tool_name: "read_file" }),
        grokEvent(3_841, "permission_resolved", { tool_name: "read_file", decision: "allow", wait_ms: 0 }),
        grokEvent(4_084, "phase_changed", { phase: "permission_prompt" }),
        grokEvent(4_084, "permission_requested", { tool_name: "run_terminal_command" }),
    ];

    it("Grok: an open permission request waits on the user, with the command and the call's id", () => {
        const snap = grokTurnState({ ...input(updates, 60), permission: permission(requested) });

        expect(snap.state).toBe("AWAITING-INPUT");
        expect(snap.asksQuestion).toBe(true);
        expect(snap.question).toBe("run_terminal_command: Print the date");
        expect(snap.questionCall).toEqual({ kind: "permission", callId: "call-0001-48" });
    });

    it("Grok: an answered request, a new turn or no event log leaves the turn as it was", () => {
        const answered = [
            ...requested,
            grokEvent(50_863, "permission_resolved", {
                tool_name: "run_terminal_command",
                decision: "allow",
                wait_ms: 46_778,
            }),
        ];

        for (const eventLog of [answered, [...requested, grokEvent(51_000, "turn_ended", { outcome: "cancelled" })]]) {
            const snap = grokTurnState({ ...input(updates, 60), permission: permission(eventLog) });
            expect(snap.state).toBe("RUNNING");
            expect(snap.asksQuestion).toBe(false);
            expect(snap.questionCall).toBeUndefined();
        }

        expect(grokTurnState(input(updates, 60)).state).toBe("RUNNING");
        const ended = [...updates, grokLine(6, "turn_completed", { stop_reason: "end_turn" })];
        expect(grokTurnState({ ...input(ended, 60), permission: permission(requested) }).asksQuestion).toBe(false);
    });

    it("Grok: a request whose call left the tail gets a time id only while it is newer than the transcript", () => {
        const noCall = [updates[0] ?? {}, grokLine(2, "agent_message_chunk", { content: { type: "text", text: "x" } })];
        const fresh = grokTurnState({ ...input(noCall, 60), permission: permission(requested) });
        expect(fresh.questionCall).toEqual({ kind: "permission", callId: `permission:${iso(4.084)}` });
        expect(fresh.question).toBe("run_terminal_command");

        const later = [...noCall, grokLine(9, "agent_message_chunk", { content: { type: "text", text: "y" } })];
        expect(grokTurnState({ ...input(later, 60), permission: permission(requested) }).asksQuestion).toBe(false);
    });

    it("Grok: a question tool wins over its own instant permission pair, with kind, id and options", () => {
        const ask = grokLine(3, "tool_call", {
            toolCallId: "call-ask",
            rawInput: { questions: [{ question: "Which one?", options: [{ label: "A" }, "B"] }] },
            _meta: { "x.ai/tool": { name: "ask_user_question", kind: "ask_user" } },
        });
        const eventLog = [grokEvent(3_000, "permission_requested", { tool_name: "ask_user_question" })];
        const snap = grokTurnState({ ...input([updates[0] ?? {}, ask], 60), permission: permission(eventLog) });

        expect(snap.question).toBe("Which one?");
        expect(snap.questionCall).toEqual({
            kind: "decision",
            callId: "call-ask",
            options: ["A", "B"],
            questionCount: 1,
        });

        const plan = grokLine(3, "tool_call", {
            toolCallId: "call-plan",
            rawInput: {},
            _meta: { "x.ai/tool": { name: "exit_plan_mode", kind: "exit_plan" } },
        });
        expect(grokTurnState(input([updates[0] ?? {}, plan], 60)).questionCall).toEqual({
            kind: "plan",
            callId: "call-plan",
        });
    });

    it("Claude and Codex: the question call carries the tool call id and the options", () => {
        const ask = claudeAssistant(
            5,
            [
                {
                    type: "tool_use",
                    id: "toolu_1",
                    name: "AskUserQuestion",
                    input: { questions: [{ question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] }] },
                },
            ],
            "tool_use"
        );
        expect(claudeTurnState(input([claudeUser(0), ask], 30)).questionCall).toEqual({
            kind: "decision",
            callId: "toolu_1",
            options: ["Yes", "No"],
            questionCount: 1,
        });

        const codex = codexTurnState(
            input(
                [
                    codexLine(0, "event_msg", { type: "task_started" }),
                    codexLine(1, "response_item", {
                        type: "function_call",
                        name: "request_user_input",
                        call_id: "call_q",
                        arguments: SafeJSON.stringify({ questions: [{ question: "Branch?", options: ["main"] }] }),
                    }),
                ],
                30
            )
        );
        expect(codex.questionCall).toEqual({ kind: "decision", callId: "call_q", options: ["main"], questionCount: 1 });
    });

    it("readTurnState reads Grok's events.jsonl beside updates.jsonl", () => {
        const dir = mkdtempSync(join(tmpdir(), "turn-state-grok-"));
        const file = join(dir, "updates.jsonl");
        writeFileSync(file, `${updates.map((line) => SafeJSON.stringify(line)).join("\n")}\n`);
        const options = { stallTimeoutMs: 900_000, now: T0 + 60_000 };

        expect(readTurnState("grok", file, options)?.asksQuestion).toBe(false);

        writeFileSync(join(dir, "events.jsonl"), `${requested.map((line) => SafeJSON.stringify(line)).join("\n")}\n`);
        const snap = readTurnState("grok", file, options);

        expect(snap?.state).toBe("AWAITING-INPUT");
        expect(snap?.questionCall).toEqual({ kind: "permission", callId: "call-0001-48" });
        // A transcript of another name has no event log, whatever lies beside it.
        const other = join(dir, "grok.jsonl");
        writeFileSync(other, readFileSync(file));
        expect(readTurnState("grok", other, options)?.asksQuestion).toBe(false);
    });
});

describe("NativeSessionReader.midWork", () => {
    const midWork = (provider: "claude" | "codex" | "grok", records: Record<string, unknown>[]) =>
        resolveHistoryProvider(provider).reader.midWork(records);

    it("Claude: a tool call or a prompt is mid-work, a finished reply and an approved shutdown are not", () => {
        expect(midWork("claude", [])).toBe(true);
        expect(midWork("claude", [claudeUser(0)])).toBe(true);
        expect(midWork("claude", [claudeUser(0), claudeAssistant(1, [{ type: "tool_use", name: "Bash" }], null)])).toBe(
            true
        );
        const streaming = claudeAssistant(1, [{ type: "text", text: "partial" }], null);
        expect(
            midWork("claude", [claudeUser(0), { ...streaming, message: SafeJSON.stringify(streaming.message) }])
        ).toBe(true);
        expect(midWork("claude", [claudeUser(0), claudeAssistant(1, [{ type: "text", text: "ok" }], "end_turn")])).toBe(
            false
        );
        // A progress row after the finished reply does not say where the agent is.
        expect(
            midWork("claude", [
                claudeUser(0),
                claudeAssistant(1, [{ type: "text", text: "ok" }], "end_turn"),
                { type: "progress", timestamp: iso(2) },
            ])
        ).toBe(false);
        const shutdown = {
            type: "tool_use",
            name: "SendMessage",
            input: { message: { type: "shutdown_response", approve: true } },
        };
        expect(midWork("claude", [claudeUser(0), claudeAssistant(1, [shutdown], "tool_use")])).toBe(false);
    });

    it("Codex: mid-work until task_complete", () => {
        const started = codexLine(0, "event_msg", { type: "task_started" });
        expect(midWork("codex", [started, codexLine(1, "response_item", { type: "reasoning" })])).toBe(true);
        expect(
            midWork("codex", [started, codexLine(2, "event_msg", { type: "task_complete", last_agent_message: "x" })])
        ).toBe(false);
    });

    it("Grok: mid-work until turn_completed", () => {
        const prompt = grokLine(0, "user_message_chunk", { content: { type: "text", text: "go" } });
        expect(midWork("grok", [prompt, grokLine(1, "tool_call")])).toBe(true);
        expect(midWork("grok", [prompt, grokLine(2, "turn_completed", { stop_reason: "end_turn" })])).toBe(false);
    });
});
