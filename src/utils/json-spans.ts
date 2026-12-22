/**
 * Spans of a JSON text read from its UTF-8 bytes without decoding or parsing it, so a reader can find the few fields
 * it needs in a record whose bulk it never uses. Strings are skipped with a byte search, which is safe in UTF-8: no
 * character's bytes hold a quote or a backslash. Every function answers null for text it cannot read as JSON.
 */

const QUOTE = 34;
const BACKSLASH = 92;
const COMMA = 44;
const COLON = 58;
const OPEN_BRACE = 123;
const CLOSE_BRACE = 125;
const OPEN_BRACKET = 91;
const CLOSE_BRACKET = 93;
const NULL_BYTES = Buffer.from("null");
const ELLIPSIS_QUOTE = Buffer.from('…"');

export interface JsonSpan {
    /** The first byte of the value. */
    start: number;
    /** The byte after the value. */
    end: number;
}

export interface JsonMember extends JsonSpan {
    /** The key as written; a key with an escape is never returned (`jsonMembers` answers null). */
    key: string;
}

function isSpace(byte: number | undefined): boolean {
    return byte === 32 || byte === 9 || byte === 10 || byte === 13;
}

export function skipJsonSpace(bytes: Uint8Array, at: number): number {
    let i = at;
    while (i < bytes.length && isSpace(bytes[i])) {
        i++;
    }

    return i;
}

/** The byte after the string that opens at `at` (a quote), or -1 when it never closes. */
function stringEnd(bytes: Buffer, at: number): number {
    let from = at + 1;
    for (;;) {
        const quote = bytes.indexOf(QUOTE, from);
        if (quote === -1) {
            return -1;
        }

        let slashes = 0;
        while (quote - slashes - 1 > at && bytes[quote - slashes - 1] === BACKSLASH) {
            slashes++;
        }

        if (slashes % 2 === 0) {
            return quote + 1;
        }

        from = quote + 1;
    }
}

/** The byte after the value that starts at `at`, or -1 when it does not end inside `bytes`. */
export function jsonValueEnd(bytes: Buffer, at: number): number {
    const first = bytes[at];
    if (first === QUOTE) {
        return stringEnd(bytes, at);
    }

    if (first === OPEN_BRACE || first === OPEN_BRACKET) {
        let depth = 0;
        let i = at;
        while (i < bytes.length) {
            const byte = bytes[i];
            if (byte === QUOTE) {
                i = stringEnd(bytes, i);
                if (i === -1) {
                    return -1;
                }

                continue;
            }

            if (byte === OPEN_BRACE || byte === OPEN_BRACKET) {
                depth++;
            } else if (byte === CLOSE_BRACE || byte === CLOSE_BRACKET) {
                depth--;
                if (depth === 0) {
                    return i + 1;
                }
            }

            i++;
        }

        return -1;
    }

    let i = at;
    while (
        i < bytes.length &&
        bytes[i] !== COMMA &&
        bytes[i] !== CLOSE_BRACE &&
        bytes[i] !== CLOSE_BRACKET &&
        !isSpace(bytes[i])
    ) {
        i++;
    }

    return i === at ? -1 : i;
}

/**
 * The members of the object that opens at `at`, in order, and the byte after it. Null when it is not an object, does
 * not end, has a key with an escape, or repeats a key (JSON.parse keeps the last one, which a caller could misread).
 */
export function jsonMembers(bytes: Buffer, at: number): { members: JsonMember[]; end: number } | null {
    if (bytes[at] !== OPEN_BRACE) {
        return null;
    }

    const members: JsonMember[] = [];
    const seen = new Set<string>();
    let i = skipJsonSpace(bytes, at + 1);
    if (bytes[i] === CLOSE_BRACE) {
        return { members, end: i + 1 };
    }

    for (;;) {
        if (bytes[i] !== QUOTE) {
            return null;
        }

        const keyEnd = stringEnd(bytes, i);
        if (keyEnd === -1 || bytes.subarray(i + 1, keyEnd - 1).includes(BACKSLASH)) {
            return null;
        }

        const key = bytes.toString("utf8", i + 1, keyEnd - 1);
        if (seen.has(key)) {
            return null;
        }

        seen.add(key);
        i = skipJsonSpace(bytes, keyEnd);
        if (bytes[i] !== COLON) {
            return null;
        }

        const start = skipJsonSpace(bytes, i + 1);
        const end = jsonValueEnd(bytes, start);
        if (end === -1) {
            return null;
        }

        members.push({ key, start, end });
        i = skipJsonSpace(bytes, end);
        if (bytes[i] === COMMA) {
            i = skipJsonSpace(bytes, i + 1);
            continue;
        }

        return bytes[i] === CLOSE_BRACE ? { members, end: i + 1 } : null;
    }
}

/** The items of the array that opens at `at`, in order. Null when it is not an array or does not end. */
export function jsonItems(bytes: Buffer, at: number): JsonSpan[] | null {
    if (bytes[at] !== OPEN_BRACKET) {
        return null;
    }

    const items: JsonSpan[] = [];
    let i = skipJsonSpace(bytes, at + 1);
    if (bytes[i] === CLOSE_BRACKET) {
        return items;
    }

    for (;;) {
        const end = jsonValueEnd(bytes, i);
        if (end === -1) {
            return null;
        }

        items.push({ start: i, end });
        i = skipJsonSpace(bytes, end);
        if (bytes[i] === COMMA) {
            i = skipJsonSpace(bytes, i + 1);
            continue;
        }

        return bytes[i] === CLOSE_BRACKET ? items : null;
    }
}

/** `bytes` with each span replaced by `null`. The spans must not overlap. */
export function withJsonNulls(bytes: Buffer, spans: readonly JsonSpan[]): Buffer {
    return withJsonValues(
        bytes,
        spans.map((span) => ({ ...span, value: NULL_BYTES }))
    );
}

/** A span and the JSON text that takes its place (`withJsonValues`). */
export interface JsonReplacement extends JsonSpan {
    value: Buffer;
}

/** The length `withJsonValues` would return, without building it: a caller that caps the result checks first. */
export function jsonLengthWith(bytes: Buffer, replacements: readonly JsonReplacement[]): number {
    return replacements.reduce(
        (length, replacement) => length + replacement.value.length - (replacement.end - replacement.start),
        bytes.length
    );
}

/** `bytes` with each span replaced by its value. The spans must not overlap. */
export function withJsonValues(bytes: Buffer, replacements: readonly JsonReplacement[]): Buffer {
    const sorted = [...replacements].sort((a, b) => a.start - b.start);
    const parts: Buffer[] = [];
    let from = 0;
    for (const replacement of sorted) {
        parts.push(bytes.subarray(from, replacement.start), replacement.value);
        from = replacement.end;
    }

    parts.push(bytes.subarray(from));
    return Buffer.concat(parts);
}

/**
 * The JSON string literal at `span` cut to at most `maxBytes` of its content, with "…" added when it was cut. The cut never splits a UTF-8 character or an escape, so the result always parses. Null when `span` is not
 * a string.
 */
export function jsonStringPrefix({
    bytes,
    span,
    maxBytes,
}: {
    bytes: Buffer;
    span: JsonSpan;
    maxBytes: number;
}): Buffer | null {
    if (bytes[span.start] !== QUOTE || bytes[span.end - 1] !== QUOTE || span.end - span.start < 2) {
        return null;
    }

    const contentEnd = span.end - 1;
    if (contentEnd - (span.start + 1) <= maxBytes) {
        return bytes.subarray(span.start, span.end);
    }

    let cut = span.start + 1 + maxBytes;
    while (cut > span.start + 1 && ((bytes[cut] ?? 0) & 0xc0) === 0x80) {
        cut -= 1;
    }

    // An escape is a backslash and one byte, or a backslash, "u" and four hex digits: never end inside one.
    for (let back = 1; back <= 5 && cut - back > span.start; back += 1) {
        const at = cut - back;
        if (bytes[at] === BACKSLASH && bytes[at + 1] === 117 && outsideEscape(bytes, at, span.start)) {
            cut = at;
            break;
        }
    }

    if (!outsideEscape(bytes, cut, span.start)) {
        cut -= 1;
    }

    // A character outside the BMP may be written as two escapes, "\ud83d\ude00": never keep its first half alone.
    if (isHighSurrogateEscape(bytes, cut - 6, span.start)) {
        cut -= 6;
    }

    return Buffer.concat([bytes.subarray(span.start, cut), ELLIPSIS_QUOTE]);
}

/** Whether the six bytes at `at` are an escape `\uD800` to `\uDBFF` that starts outside another escape. */
function isHighSurrogateEscape(bytes: Buffer, at: number, floor: number): boolean {
    if (at <= floor || bytes[at] !== BACKSLASH || bytes[at + 1] !== 117 || !outsideEscape(bytes, at, floor)) {
        return false;
    }

    const code = Number.parseInt(bytes.toString("latin1", at + 2, at + 6), 16);
    return code >= 0xd800 && code <= 0xdbff;
}

/** Whether the byte at `at` starts outside an escape: an even run of backslashes stands before it. */
function outsideEscape(bytes: Buffer, at: number, floor: number): boolean {
    let run = 0;
    while (at - run - 1 > floor && bytes[at - run - 1] === BACKSLASH) {
        run += 1;
    }

    return run % 2 === 0;
}
