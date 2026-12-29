import { isRecord } from "@genesiscz/utils/object";

/** The value at a dotted path of an answer nobody promised a shape for, or undefined. */
export function at(value: unknown, path: string): unknown {
    let current: unknown = value;

    for (const key of path.split(".")) {
        if (!isRecord(current)) {
            return undefined;
        }

        current = current[key];
    }

    return current;
}

export function text(value: unknown): string | null {
    return typeof value === "string" && value.length > 0 ? value : null;
}

/** A finite number, also when the source sent it as digits in a string (X sends view counts that way). */
export function count(value: unknown): number | null {
    const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
    return typeof number === "number" && Number.isFinite(number) ? number : null;
}

export function list(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}

/** ISO time from X's own date text, seconds or milliseconds. */
export function isoTime(value: unknown): string | null {
    const ms = typeof value === "number" ? (value < 1e11 ? value * 1000 : value) : Date.parse(text(value) ?? "");
    const date = new Date(ms);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
