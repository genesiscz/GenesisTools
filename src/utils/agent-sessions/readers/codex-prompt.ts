/**
 * Codex's `lastPrompt`. A typed prompt is an event: `item_completed` of a `UserMessage` item (the app-server
 * rollouts; every December 2026 rollout of a session a person drove has them) or `user_message` (older rollouts). The
 * `response_item` user messages are not read: beside each typed prompt they carry AGENTS.md, the environment context,
 * a T3 context handoff summary and imported history, none of which anybody typed. A compaction writes a `compacted`
 * row and a `ContextCompaction` item, never a user message, so no summary is taken for a prompt. A sub-agent's
 * rollout holds no such event (its task came from its lead), so its prompt is null. Codex has no side chains: every
 * row's time is the session's own.
 */
import { isWrapperUserText } from "@genesiscz/utils/agent-sessions/user-text";
import { SafeJSON } from "@genesiscz/utils/json";
import { isRecord } from "@genesiscz/utils/object";
import type { LastPromptRead } from "../types";
import { type PromptDialect, type PromptRow, readLastPrompt, rowTime } from "./session-prompt";

/** The text of a `UserMessage` item: its text parts, joined. */
function userMessageItemText(item: Record<string, unknown>): string {
    if (!Array.isArray(item.content)) {
        return "";
    }

    return item.content
        .map((part: unknown) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
        .filter(Boolean)
        .join("\n");
}

/** The raw text a person typed in one Codex event payload, or null. */
function typedText(payload: Record<string, unknown>): string | null {
    let text = "";

    if (payload.type === "item_completed" && isRecord(payload.item) && payload.item.type === "UserMessage") {
        text = userMessageItemText(payload.item);
    } else if (payload.type === "user_message" && typeof payload.message === "string") {
        // An older rollout marked the instructions and the environment it sent as such events with a `kind`.
        text = payload.kind === undefined || payload.kind === "plain" ? payload.message : "";
    }

    return text.trim() && !isWrapperUserText(text) ? text : null;
}

export function codexPromptRow(line: string): PromptRow | undefined {
    let value: unknown;

    try {
        value = SafeJSON.parse(line, { strict: true });
    } catch {
        // A row cut by the read or still being written: it is no part of the answer.
        return undefined;
    }

    if (!isRecord(value)) {
        return undefined;
    }

    const typed = value.type === "event_msg" && isRecord(value.payload) ? typedText(value.payload) : null;
    return { at: rowTime(value.timestamp), typed };
}

const CODEX_PROMPT: PromptDialect = { row: codexPromptRow, timedRows: true };

export function codexLastPrompt(transcriptPath: string): LastPromptRead {
    return readLastPrompt(transcriptPath, CODEX_PROMPT);
}
