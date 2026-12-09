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
    const sorted = [...spans].sort((a, b) => a.start - b.start);
    const parts: Buffer[] = [];
    let from = 0;
    for (const span of sorted) {
        parts.push(bytes.subarray(from, span.start), NULL_BYTES);
        from = span.end;
    }

    parts.push(bytes.subarray(from));
    return Buffer.concat(parts);
}
