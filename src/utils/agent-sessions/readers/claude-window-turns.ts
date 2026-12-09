import type { WindowContext } from "@genesiscz/utils/agent-sessions/types";
import { claudeMessagesToTurns } from "@genesiscz/utils/ai/transcripts/claude";
import type { TranscriptTurn } from "@genesiscz/utils/ai/transcripts/types";
import type { ConversationMessage } from "@genesiscz/utils/claude/types";
import { isObject } from "@genesiscz/utils/object";

/**
 * The turns of a window of records as the full parse builds them. One API response is written as one row per content
 * block, all sharing message.id, and the full parse puts its usage on its first visible row with its last row's figures.
 * A window cut inside a response put the usage on its own first row of it and took the figures of its own last row, so
 * the rows of the window's first and last responses that `context` holds are parsed with it and their turns dropped.
 * When the first response reaches back past everything the caller read (`fromFileStart` false), its first row is
 * unknown and its turns in the window carry no usage, as the full parse gives it to a row before them. A window of the
 * end of a file (`TranscriptParser.fromLines`) passes no context: its caller drops the window's first turn.
 */
export function claudeWindowTurns(values: Record<string, unknown>[], context?: WindowContext): TranscriptTurn[] {
    const rows = values.filter(claudeMessage);
    if (!context) {
        return claudeMessagesToTurns(rows);
    }

    const before = context.before.filter(claudeMessage);
    const after = context.after.filter(claudeMessage);
    const head = responseOf(rows[0]);
    let from = before.length;
    while (head !== null && from > 0 && responseOf(before[from - 1]) === head) {
        from -= 1;
    }

    const tail = responseOf(rows[rows.length - 1]);
    let to = 0;
    while (tail !== null && to < after.length && responseOf(after[to]) === tail) {
        to += 1;
    }

    const leading = before.slice(from);
    const trailing = after.slice(0, to);
    const added = new Set([...leading, ...trailing].map((row) => row.uuid));
    const turns = claudeMessagesToTurns([...leading, ...rows, ...trailing]).filter((turn) => !added.has(turn.id));
    if (head === null || from > 0 || context.fromFileStart) {
        return turns;
    }

    const headRows = new Set(rows.filter((row) => responseOf(row) === head).map((row) => row.uuid));
    return turns.map((turn) => {
        if (!headRows.has(turn.id) || !turn.usage) {
            return turn;
        }

        const { usage: _unknown, ...rest } = turn;
        return rest;
    });
}

/** The message id of an assistant row: every row of one API response carries it. */
function responseOf(row: Record<string, unknown> | undefined): string | null {
    if (row?.type !== "assistant" || !isObject(row.message)) {
        return null;
    }

    return typeof row.message.id === "string" ? row.message.id : null;
}

/** A conversation row of a Claude transcript: a user or assistant record whose content the turn builder reads. */
function claudeMessage(value: Record<string, unknown>): value is Record<string, unknown> & ConversationMessage {
    const message = isObject(value.message) ? value.message : {};

    if (typeof value.uuid !== "string" || (value.type !== "user" && value.type !== "assistant")) {
        return false;
    }

    if (value.type === "user" && typeof message.content === "string") {
        return true;
    }

    return (
        Array.isArray(message.content) &&
        message.content.every(
            (part) =>
                isObject(part) &&
                typeof part.type === "string" &&
                (part.type !== "text" || typeof part.text === "string") &&
                (part.type !== "tool_use" ||
                    (typeof part.id === "string" && typeof part.name === "string" && isObject(part.input))) &&
                (part.type !== "tool_result" ||
                    !Array.isArray(part.content) ||
                    part.content.every(
                        (item) =>
                            isObject(item) &&
                            typeof item.type === "string" &&
                            (item.type !== "text" || typeof item.text === "string")
                    ))
        )
    );
}
