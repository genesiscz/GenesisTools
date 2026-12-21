/**
 * The search part of a dashboard URL in the plain form a person can read and type: a list is one param per value
 * ("?severity=critical&severity=high"), true and false are words, every other value is its text. An old link that
 * wrote a value as JSON ("?severity=%5B%22critical%22%5D") still reads.
 */
import { SafeJSON } from "@genesiscz/utils/json";

/** Text that the reader would take for a boolean or for JSON. */
function readsAsSomethingElse(text: string): boolean {
    return text === "true" || text === "false" || /^[[{"]/.test(text);
}

function plain(value: unknown): string {
    if (typeof value === "string") {
        // Quoted, the text comes back as the same text.
        return readsAsSomethingElse(value) ? (SafeJSON.stringify(value) ?? value) : value;
    }

    if (typeof value === "number" || typeof value === "boolean") {
        return String(value);
    }

    return SafeJSON.stringify(value) ?? "";
}

/** The search string of a search object, with its leading "?", or "" when nothing is set. */
export function stringifyWorkUrl(search: Record<string, unknown>): string {
    const params = new URLSearchParams();

    for (const [key, value] of Object.entries(search)) {
        if (value === undefined || value === null) {
            continue;
        }

        for (const entry of Array.isArray(value) ? value : [value]) {
            params.append(key, plain(entry));
        }
    }

    const text = params.toString();
    return text.length === 0 ? "" : `?${text}`;
}

function readValue(raw: string): unknown {
    if (raw === "true" || raw === "false") {
        return raw === "true";
    }

    // The JSON form the router wrote before (an array, an object or a quoted string), and a quoted text of today.
    if (/^[[{"]/.test(raw)) {
        try {
            return SafeJSON.parse(raw, { strict: true });
        } catch {
            return raw;
        }
    }

    return raw;
}

/** The search object of a search string; a key given twice or more is a list. */
export function parseWorkUrl(text: string): Record<string, unknown> {
    const params = new URLSearchParams(text.startsWith("?") ? text.slice(1) : text);
    const search: Record<string, unknown> = {};

    for (const key of new Set(params.keys())) {
        const values = params.getAll(key).map(readValue);
        search[key] = values.length === 1 ? values[0] : values.flat();
    }

    return search;
}
