/**
 * Transcript tails for `NativeSessionReader.lastPrompt`, one per harness, with what each one must answer. The reader
 * tests and the `who` tests share them, so the transcript formats stay inside the readers folder.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";

export interface LastPromptFixture {
    /** The transcript rows, oldest first. */
    rows: Record<string, unknown>[];
    /** What `lastPrompt` answers for the whole tail. */
    prompt: string | null;
    lastActivityAt: number | null;
    /** The rows before the newest prompt (an older prompt, then a compaction), and what they answer. */
    before: { rows: number; prompt: string | null; lastActivityAt: number | null };
    /** What the reader's metadata takes for the session's first prompt, the title of a session nobody named. */
    firstPrompt: string;
}

/**
 * The label T3 Code puts in front of a task that one thread delegates to another through T3's tools (read in Claude
 * transcripts of delegated threads on 2026-12-17). The task after it is the delegated session's own prompt.
 */
const T3_DELEGATION_LABEL =
    "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]";
const delegated = (task: string): string => `${T3_DELEGATION_LABEL}\n\n${task}`;

/**
 * What T3 Code's pull-request watch sends when it wakes a thread (`pullRequestWatchMessage`): a notice delivered as a
 * user message in Claude and Codex alike, which nobody typed.
 */
const T3_PULL_REQUEST_NOTICE =
    "Update on pull request #42 (https://github.com/example/shop/pull/42), which T3 Code is watching for you:\n" +
    "- All 2 checks passed on 1a2b3c4.\n\nLook into each item and act on it as your task requires.";

const claudeAt = (time: string): string => `2026-12-15T${time}.000Z`;

/**
 * The task a T3 thread delegated to this session, a reply, then a prompt with a harness block in front of it, a reply,
 * a tool result, a meta notice, a T3 pull-request notice and a compaction summary (all `user` rows nobody typed), then
 * a sub-agent's row whose later time is not the session's clock.
 */
export const CLAUDE_LAST_PROMPT: LastPromptFixture = {
    rows: [
        {
            type: "user",
            timestamp: claudeAt("09:00:00"),
            message: { content: delegated("upgrade the invoice library\nand open a pull request") },
        },
        { type: "assistant", timestamp: claudeAt("09:00:02"), message: { model: "claude-opus-5-5", content: [] } },
        {
            type: "user",
            timestamp: claudeAt("09:00:05"),
            message: { content: "<system-reminder>noise</system-reminder>fix   the\n drain" },
        },
        {
            type: "assistant",
            timestamp: claudeAt("09:00:08"),
            message: { model: "claude-opus-5-5", content: [{ type: "text", text: "working" }] },
        },
        {
            type: "user",
            timestamp: claudeAt("09:00:10"),
            message: {
                content: [{ type: "tool_result", tool_use_id: "t1", content: "Bash completed with no output" }],
            },
        },
        { type: "user", timestamp: claudeAt("09:00:20"), isMeta: true, message: { content: "meta notice" } },
        { type: "user", timestamp: claudeAt("09:20:00"), message: { content: T3_PULL_REQUEST_NOTICE } },
        {
            type: "user",
            timestamp: claudeAt("09:30:00"),
            isCompactSummary: true,
            message: {
                content: `This session is being continued from a previous conversation. ${"summary ".repeat(200)}`,
            },
        },
        { type: "assistant", timestamp: claudeAt("10:00:00"), isSidechain: true, message: { content: [] } },
        { type: "file-history-snapshot", snapshot: {} },
    ],
    prompt: "fix the drain",
    lastActivityAt: Date.parse(claudeAt("09:30:00")),
    before: {
        rows: 2,
        prompt: "upgrade the invoice library and open a pull request",
        lastActivityAt: Date.parse(claudeAt("09:00:02")),
    },
    firstPrompt: "upgrade the invoice library\nand open a pull request",
};

const codexAt = (minute: number): string => `2026-12-16T10:${String(minute).padStart(2, "0")}:00.000Z`;
const codexUserItem = (minute: number, text: string): Record<string, unknown> => ({
    timestamp: codexAt(minute),
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
});

/**
 * The injected context a rollout opens with, an older `user_message` event (one marked as the environment, one a task
 * a T3 thread delegated, with its response item), a compaction, an app-server `UserMessage` item with its response item, then a T3 context handoff summary
 * that only exists as a response item, a T3 pull-request notice delivered as a `UserMessage` item, and a token count
 * as the newest row.
 */
export const CODEX_LAST_PROMPT: LastPromptFixture = {
    rows: [
        { timestamp: codexAt(0), type: "session_meta", payload: { id: "fixture-thread", cwd: "/projects/shop" } },
        codexUserItem(0, "# AGENTS.md instructions\n\nBe brief."),
        codexUserItem(0, "<environment_context>\n  <cwd>/projects/shop</cwd>\n</environment_context>"),
        {
            timestamp: codexAt(1),
            type: "event_msg",
            payload: { type: "user_message", message: "<cwd>/projects/shop</cwd>", kind: "environment_context" },
        },
        {
            timestamp: codexAt(2),
            type: "event_msg",
            payload: { type: "user_message", message: delegated("fix the invoice export") },
        },
        codexUserItem(2, delegated("fix the invoice export")),
        {
            timestamp: codexAt(3),
            type: "response_item",
            payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Fixed." }] },
        },
        {
            timestamp: codexAt(4),
            type: "compacted",
            payload: {
                message: "",
                replacement_history: [
                    {
                        type: "message",
                        role: "user",
                        content: [{ type: "input_text", text: "fix the invoice export" }],
                    },
                ],
            },
        },
        {
            timestamp: codexAt(4),
            type: "event_msg",
            payload: { type: "item_completed", item: { type: "ContextCompaction", id: "compaction-1" } },
        },
        {
            timestamp: codexAt(5),
            type: "event_msg",
            payload: {
                type: "item_completed",
                item: {
                    type: "UserMessage",
                    id: "message-2",
                    content: [{ type: "text", text: "now add a test\nfor the export", text_elements: [] }],
                },
            },
        },
        codexUserItem(5, "now add a test\nfor the export"),
        codexUserItem(6, "Context handoff (full_thread_summary):\nProvider context handoff. Covered app runs: 1-3."),
        {
            timestamp: codexAt(6),
            type: "event_msg",
            payload: {
                type: "item_completed",
                item: {
                    type: "UserMessage",
                    id: "message-3",
                    content: [{ type: "text", text: T3_PULL_REQUEST_NOTICE, text_elements: [] }],
                },
            },
        },
        codexUserItem(6, T3_PULL_REQUEST_NOTICE),
        { timestamp: codexAt(7), type: "event_msg", payload: { type: "token_count", info: null } },
    ],
    prompt: "now add a test for the export",
    lastActivityAt: Date.parse(codexAt(7)),
    before: { rows: 9, prompt: "fix the invoice export", lastActivityAt: Date.parse(codexAt(4)) },
    firstPrompt: "fix the invoice export",
};

/**
 * Grok's rows: the project instructions, a task a T3 thread delegated in its `<user_query>` wrapper, the compaction summary
 * (`compaction_meta`), the newest typed prompt, a system reminder, then the turn's reasoning, tool call and result.
 * No row carries a time.
 */
export const GROK_LAST_PROMPT: LastPromptFixture = {
    rows: [
        { type: "system", content: "You are Grok." },
        {
            type: "user",
            synthetic_reason: "project_instructions",
            content: [{ type: "text", text: "<user_info>\nOS Version: macos\n</user_info>" }],
        },
        {
            type: "user",
            prompt_index: 1,
            content: [{ type: "text", text: `<user_query>\n${delegated("repair the invoices")}\n</user_query>` }],
        },
        { type: "assistant", content: "Repaired." },
        {
            type: "user",
            synthetic_reason: "compaction_meta",
            content: [{ type: "text", text: "This session is being continued from a previous conversation." }],
        },
        {
            type: "user",
            prompt_index: 2,
            content: [{ type: "text", text: "<user_query>\nnow ship it\n</user_query>" }],
        },
        {
            type: "user",
            synthetic_reason: "system_reminder",
            content: [{ type: "text", text: "<system-reminder>\nskills\n</system-reminder>" }],
        },
        { type: "reasoning", summary: [] },
        { type: "assistant", content: "", tool_calls: [{ id: "call-1", name: "bash", arguments: "{}" }] },
        { type: "tool_result", tool_call_id: "call-1", content: "ok" },
    ],
    prompt: "now ship it",
    lastActivityAt: null,
    before: { rows: 5, prompt: "repair the invoices", lastActivityAt: null },
    firstPrompt: "repair the invoices",
};

/** `rows` written as a transcript in a new temp folder; returns its path. */
export function writeTranscript(rows: readonly Record<string, unknown>[], name = "transcript.jsonl"): string {
    const path = join(mkdtempSync(join(tmpdir(), "gt-last-prompt-")), name);
    writeFileSync(path, rows.map((row) => `${SafeJSON.stringify(row, { strict: true })}\n`).join(""));
    return path;
}
