/**
 * Claude's `lastPrompt`: the newest `user` row a person typed, and the newest row of the session's own chain.
 *
 * Every tool result is a `user` row too, so only its text blocks count (`humanTextOf`). A meta row is the harness's.
 * A compaction summary is a `user` row that nobody typed: Claude Code writes the whole summary of the earlier
 * conversation into it (11,000 to 24,000 characters in 10 of 26 live sessions on 2026-12-17). It still counts as
 * activity, but the prompt is the newest one before or after it. A side-chain row is a sub-agent's: counting it in a
 * parent transcript would report the sub-agent's clock as the session's, which makes an idle pane look busy (the
 * statusline's `@HH:MM:SS` follows the same rule); a sub-agent's own transcript holds only side-chain rows, so there
 * they count, as in `claudeCurrentModel`.
 */
import { humanTextOf } from "@genesiscz/utils/claude/session.utils";
import { SafeJSON } from "@genesiscz/utils/json";
import { isRecord } from "@genesiscz/utils/object";
import type { LastPromptRead } from "../types";
import { isClaudeSubagentPath } from "./claude-subagent-path";
import { lastPromptIn, type PromptDialect, type PromptRow, readLastPrompt, rowTime } from "./session-prompt";

/** What one Claude row says; `acceptSidechain` for a sub-agent's own transcript. */
function claudePromptRow(line: string, acceptSidechain: boolean): PromptRow | undefined {
    let value: unknown;

    try {
        value = SafeJSON.parse(line, { strict: true });
    } catch {
        // A row cut by the read or still being written: it is no part of the answer.
        return undefined;
    }

    if (!isRecord(value) || (value.type !== "user" && value.type !== "assistant")) {
        return undefined;
    }

    if (value.isSidechain === true && !acceptSidechain) {
        return undefined;
    }

    const typed = value.type === "user" && value.isMeta !== true && value.isCompactSummary !== true;
    const content = typed && isRecord(value.message) ? value.message.content : undefined;
    const text = typeof content === "string" || Array.isArray(content) ? humanTextOf(content) : "";
    return { at: rowTime(value.timestamp), typed: text || null };
}

function claudePromptDialect(acceptSidechain: boolean): PromptDialect {
    return { row: (line) => claudePromptRow(line, acceptSidechain), timedRows: true };
}

/** `lastPrompt` over Claude transcript lines (oldest first) of a main session; the prompt is not cut. */
export function claudeLastPromptIn(lines: readonly string[]): LastPromptRead {
    return lastPromptIn(lines, claudePromptDialect(false));
}

export function claudeLastPrompt(transcriptPath: string): LastPromptRead {
    return readLastPrompt(transcriptPath, claudePromptDialect(isClaudeSubagentPath(transcriptPath)));
}
