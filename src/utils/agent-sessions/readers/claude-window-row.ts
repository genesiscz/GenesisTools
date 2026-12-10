import { SafeJSON } from "@genesiscz/utils/json";
import {
    type JsonReplacement,
    jsonItems,
    jsonMembers,
    jsonStringPrefix,
    skipJsonSpace,
    withJsonValues,
} from "@genesiscz/utils/json-spans";
import { isObject } from "@genesiscz/utils/object";

/** A value up to this size is kept as written. */
const KEEP_BYTES = 4 * 1024;
/** A long text keeps this much of its start. */
const TEXT_PREFIX_BYTES = 2 * 1024;
/** A slim row larger than this (a line of many long blocks) is not worth reading either. */
const MAX_ROW_BYTES = 64 * 1024;
const EMPTY_OBJECT = Buffer.from("{}");
const EMPTY_STRING = Buffer.from('""');
const NULL = Buffer.from("null");

/**
 * A Claude row too long for a transcript window, cut to what the window's turns need: its type, uuid, time, message
 * id, model and usage as written, each content block's type and ids, and the start of each long text. A response is
 * one row per content block, and its usage belongs on its first visible row with its last row's figures, so a window
 * that dropped a long row of a response moved that usage. Long values are found by their byte spans and never decoded:
 * a text keeps its first 2 KB and "…", a tool input becomes {}, and anything else long becomes null. Null for a line
 * that is not a JSON object or whose slim form is still over 64 KB.
 */
export function claudeWindowRow(line: Buffer): Record<string, unknown> | null {
    const top = jsonMembers(line, skipJsonSpace(line, 0));
    if (!top) {
        return null;
    }

    const replacements: JsonReplacement[] = [];
    for (const member of top.members) {
        if (member.key === "message") {
            if (!slimMessage(line, member.start, replacements)) {
                return null;
            }

            continue;
        }

        if (member.end - member.start > KEEP_BYTES) {
            replacements.push({ start: member.start, end: member.end, value: NULL });
        }
    }

    const slim = withJsonValues(line, replacements);
    if (slim.length > MAX_ROW_BYTES) {
        return null;
    }

    const value: unknown = SafeJSON.parse(slim.toString("utf8"), { strict: true });
    return isObject(value) ? value : null;
}

function slimMessage(line: Buffer, at: number, replacements: JsonReplacement[]): boolean {
    if (line[at] !== 123) {
        return true;
    }

    const message = jsonMembers(line, at);
    if (!message) {
        return false;
    }

    for (const member of message.members) {
        if (member.end - member.start <= KEEP_BYTES) {
            continue;
        }

        if (member.key !== "content") {
            replacements.push({ start: member.start, end: member.end, value: NULL });
            continue;
        }

        const text = jsonStringPrefix({ bytes: line, span: member, maxBytes: TEXT_PREFIX_BYTES });
        if (text) {
            replacements.push({ start: member.start, end: member.end, value: text });
            continue;
        }

        const blocks = jsonItems(line, member.start);
        if (!blocks) {
            return false;
        }

        for (const block of blocks) {
            if (block.end - block.start > KEEP_BYTES && !slimBlock(line, block.start, replacements)) {
                return false;
            }
        }
    }

    return true;
}

/** One content block: a long text keeps its start, a long tool input becomes {}, any other long value null or "". */
function slimBlock(line: Buffer, at: number, replacements: JsonReplacement[]): boolean {
    const block = jsonMembers(line, at);
    if (!block) {
        return false;
    }

    for (const member of block.members) {
        if (member.end - member.start <= KEEP_BYTES) {
            continue;
        }

        const text = jsonStringPrefix({ bytes: line, span: member, maxBytes: TEXT_PREFIX_BYTES });
        if (text && (member.key === "text" || member.key === "thinking")) {
            replacements.push({ start: member.start, end: member.end, value: text });
        } else if (member.key === "input") {
            replacements.push({ start: member.start, end: member.end, value: EMPTY_OBJECT });
        } else if (member.key === "content") {
            // A tool result's output: the window shows none of it, and "" keeps the block a string-content result.
            replacements.push({ start: member.start, end: member.end, value: EMPTY_STRING });
        } else {
            replacements.push({ start: member.start, end: member.end, value: NULL });
        }
    }

    return true;
}
