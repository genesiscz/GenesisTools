import { SafeJSON } from "@genesiscz/utils/json";
import {
    type JsonMember,
    type JsonReplacement,
    jsonItems,
    jsonLengthWith,
    jsonMembers,
    jsonStringPrefix,
    skipJsonSpace,
    withJsonValues,
} from "@genesiscz/utils/json-spans";
import { logger } from "@genesiscz/utils/logger";
import { isObject } from "@genesiscz/utils/object";

/** A value up to this size is kept as written. */
const KEEP_BYTES = 4 * 1024;
/** A long text keeps this much of its start. */
const TEXT_PREFIX_BYTES = 2 * 1024;
/** A slim row larger than this (a line of many long blocks) is not worth reading either. */
const MAX_ROW_BYTES = 64 * 1024;

/** How far content is cut: a block or a block's value up to `keep` bytes stays as written, a long text keeps `prefix`. */
interface ContentCut {
    keep: number;
    prefix: number;
}

/** The first cut: what one long block or value needs. */
const FIRST_CUT: ContentCut = { keep: KEEP_BYTES, prefix: TEXT_PREFIX_BYTES };
/** A row of many short blocks (70 texts of 1,000 characters) is still over 64 KB after the first cut: each block is cut. */
const BLOCK_CUT: ContentCut = { keep: 256, prefix: 128 };
const EMPTY_OBJECT = Buffer.from("{}");
const EMPTY_STRING = Buffer.from('""');
const NULL = Buffer.from("null");

/**
 * A Claude row too long for a transcript window, cut to what the window's turns need: its type, uuid, time, message
 * id, model and usage as written, each content block's type and ids, and the start of each long text. A response is
 * one row per content block, and its usage belongs on its first visible row with its last row's figures, so a window
 * that dropped a long row of a response moved that usage. Long values are found by their byte spans and never decoded:
 * a text keeps its first 2 KB and "…", a tool input becomes {}, and anything else long becomes null. Null for a line
 * that is not a JSON object, whose slim form does not parse, or that is still over 64 KB with every content block cut
 * to 256 bytes.
 */
export function claudeWindowRow(line: Buffer): Record<string, unknown> | null {
    const top = jsonMembers(line, skipJsonSpace(line, 0));
    if (!top) {
        return null;
    }

    for (const cut of [FIRST_CUT, BLOCK_CUT]) {
        const replacements = slimRow(line, top.members, cut);
        if (!replacements) {
            return null;
        }

        // A cut that stays too large is not built: the copy of a wide row would be thrown away.
        if (jsonLengthWith(line, replacements) <= MAX_ROW_BYTES) {
            return parsedRow(withJsonValues(line, replacements));
        }
    }

    logger.debug({ bytes: line.length }, "claude window row: over 64 KB even with every block cut; skipped");
    return null;
}

/** The replacements that cut a row's long values, or null when its message is not readable JSON. */
function slimRow(line: Buffer, members: readonly JsonMember[], cut: ContentCut): JsonReplacement[] | null {
    const replacements: JsonReplacement[] = [];
    for (const member of members) {
        if (member.key === "message") {
            if (!slimMessage({ line, at: member.start, replacements, cut })) {
                return null;
            }

            continue;
        }

        if (member.end - member.start > KEEP_BYTES) {
            replacements.push({ start: member.start, end: member.end, value: NULL });
        }
    }

    return replacements;
}

/** The cut row as an object. The spans check structure but not each literal, so a row such as `"a":tru` is skipped. */
function parsedRow(slim: Buffer): Record<string, unknown> | null {
    try {
        const value: unknown = SafeJSON.parse(slim.toString("utf8"), { strict: true });
        return isObject(value) ? value : null;
    } catch (error) {
        logger.debug({ error, bytes: slim.length }, "claude window row: the cut row does not parse; skipped");
        return null;
    }
}

function slimMessage(input: { line: Buffer; at: number; replacements: JsonReplacement[]; cut: ContentCut }): boolean {
    const { line, at, replacements, cut } = input;
    if (line[at] !== 123) {
        return true;
    }

    const message = jsonMembers(line, at);
    if (!message) {
        return false;
    }

    for (const member of message.members) {
        // Only the content is cut further: the usage and the ids stay as written up to the first cut's size.
        if (member.end - member.start <= (member.key === "content" ? cut.keep : KEEP_BYTES)) {
            continue;
        }

        if (member.key !== "content") {
            replacements.push({ start: member.start, end: member.end, value: NULL });
            continue;
        }

        const text = jsonStringPrefix({ bytes: line, span: member, maxBytes: cut.prefix });
        if (text) {
            replacements.push({ start: member.start, end: member.end, value: text });
            continue;
        }

        const blocks = jsonItems(line, member.start);
        if (!blocks) {
            return false;
        }

        for (const block of blocks) {
            if (block.end - block.start > cut.keep && !slimBlock({ line, at: block.start, replacements, cut })) {
                return false;
            }
        }
    }

    return true;
}

/** One content block: a long text keeps its start, a long tool input becomes {}, any other long value null or "". */
function slimBlock(input: { line: Buffer; at: number; replacements: JsonReplacement[]; cut: ContentCut }): boolean {
    const { line, at, replacements, cut } = input;
    const block = jsonMembers(line, at);
    if (!block) {
        return false;
    }

    for (const member of block.members) {
        if (member.end - member.start <= cut.keep) {
            continue;
        }

        const text = jsonStringPrefix({ bytes: line, span: member, maxBytes: cut.prefix });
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
