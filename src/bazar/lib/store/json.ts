import { SafeJSON } from "@genesiscz/utils/json";

/** Strict JSON for stored columns: no comment-json boxing, the value narrowed by the caller from unknown. */
export function toJson(value: unknown): string {
    return SafeJSON.stringify(value, { strict: true });
}

export function fromJson(text: string | null): unknown {
    if (text === null || text === "") {
        return null;
    }

    const parsed: unknown = SafeJSON.parse(text, { strict: true });
    return parsed;
}

export function stringArray(text: string | null): string[] {
    const value = fromJson(text);

    if (!Array.isArray(value)) {
        return [];
    }

    return value.filter((item): item is string => typeof item === "string");
}

export function stringRecord(text: string | null): Record<string, string> {
    const value = fromJson(text);
    const out: Record<string, string> = {};

    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return out;
    }

    for (const [key, item] of Object.entries(value)) {
        if (typeof item === "string") {
            out[key] = item;
        }
    }

    return out;
}
