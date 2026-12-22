import { SafeJSON } from "@genesiscz/utils/json";
import type { z } from "zod";

/**
 * A command that validates its flags with the schema another door (a REPL toolset, an RPC) already takes: the
 * schema's refusal, one line per problem, each under the flag that set the field (`--ocr-min-chars: Too big: …`).
 * `flags` maps a field path (`ocr.minChars`, or its first key `ocr`) to the flag; an unmapped path is printed as is.
 */
export function flagIssues(error: z.ZodError, flags: Readonly<Record<string, string>>): string {
    return error.issues
        .map((issue) => {
            const path = issue.path.map(String).join(".");
            const flag = flags[path] ?? flags[String(issue.path[0] ?? "")] ?? (path || "options");
            return `${flag}: ${issue.message}`;
        })
        .join("\n");
}

/** A wrong value as it was typed, cut short so one field cannot fill the screen. */
function shown(value: unknown): string {
    const text = SafeJSON.stringify(value) ?? String(value);
    return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

function valueAt(input: unknown, path: ReadonlyArray<PropertyKey>): unknown {
    return path.reduce<unknown>(
        (value, key) => (typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined),
        input
    );
}

function plainIssue(issue: z.core.$ZodIssue, value: unknown, name: string): string {
    const allowed = issue.code === "invalid_value" ? issue.values : "options" in issue ? issue.options : undefined;

    if (allowed) {
        const choices = `use one of ${allowed.map(String).join(", ")}`;
        return value === undefined ? `${name} is missing, ${choices}` : `${name} is ${shown(value)}, ${choices}`;
    }

    if (issue.code === "invalid_type") {
        return value === undefined
            ? `${name} is missing, it takes a ${issue.expected}`
            : `${name} is ${shown(value)}, it takes a ${issue.expected}`;
    }

    return value === undefined ? `${name}: ${issue.message}` : `${name} is ${shown(value)}: ${issue.message}`;
}

/**
 * A refused input as one plain sentence a person can act on: each field, the wrong value and what is allowed. A raw
 * ZodError prints its JSON array instead. `flags` names a field as the person typed it (`mode` as `--mode`); `within`
 * names the one flag that holds the whole input (a JSON flag).
 */
export function plainIssues({
    error,
    input,
    flags = {},
    within,
}: {
    error: z.ZodError;
    input: unknown;
    flags?: Readonly<Record<string, string>>;
    within?: string;
}): string {
    const problems = error.issues.map((issue) => {
        const path = issue.path.map(String).join(".");
        const name = flags[path] ?? (path ? `"${path}"` : "the value");
        return plainIssue(issue, valueAt(input, issue.path), name);
    });
    return `${within ? `${within}: ` : ""}${problems.join("; ")}.`;
}

/** `schema.parse(input)`, or one Error whose lines name the flags (`flagIssues`). */
export function parseFlags<S extends z.ZodType>(
    schema: S,
    input: unknown,
    flags: Readonly<Record<string, string>>
): z.infer<S> {
    const parsed = schema.safeParse(input);

    if (!parsed.success) {
        throw new Error(flagIssues(parsed.error, flags));
    }

    return parsed.data;
}
