/**
 * Shared object utilities for CLI tools.
 */

/**
 * Type guard: returns true if `value` is a plain object (not null, not an array).
 */
export function isObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Type guard: returns true if `value` is any non-null object, arrays included. Use `isObject` to refuse arrays.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

/** The value of a key that the record itself has: never a member of `Object`, such as "constructor". */
export function ownValue<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
    return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Deep merge `source` into `target`. Only merges plain objects recursively;
 * arrays and primitives are overwritten.
 */
export function deepMerge<T extends object>(target: T, source: Partial<T>): T {
    const result = { ...target };
    for (const key of Object.keys(source)) {
        if (key === "__proto__" || key === "constructor" || key === "prototype") {
            continue;
        }

        const sourceValue = (source as Record<string, unknown>)[key];
        const targetValue = (result as Record<string, unknown>)[key];

        if (sourceValue !== undefined && isObject(sourceValue) && isObject(targetValue)) {
            (result as Record<string, unknown>)[key] = deepMerge(
                targetValue as Record<string, unknown>,
                sourceValue as Record<string, unknown>
            );
        } else if (sourceValue !== undefined) {
            (result as Record<string, unknown>)[key] = sourceValue;
        }
    }
    return result;
}

/** The same JSON value with every string in it changed, at any depth. Keys stay. */
/**
 * Applies `change` to the string under every key that `fields` names, at any depth, and leaves every other string as it
 * is. For a saved document in which some fields name a file and the rest are a person's words.
 */
export function mapFields(value: unknown, fields: ReadonlySet<string>, change: (text: string) => string): unknown {
    if (Array.isArray(value)) {
        return value.map((item) => mapFields(item, fields, change));
    }

    if (!isObject(value)) {
        return value;
    }

    return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
            key,
            typeof item === "string" && fields.has(key) ? change(item) : mapFields(item, fields, change),
        ])
    );
}

export function mapStrings(value: unknown, change: (text: string) => string): unknown {
    if (typeof value === "string") {
        return change(value);
    }

    if (Array.isArray(value)) {
        return value.map((item) => mapStrings(item, change));
    }

    return isObject(value)
        ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, change)]))
        : value;
}
