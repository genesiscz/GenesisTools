/**
 * Commander commands made from a method table: one command per method, the named keys as positional words, every
 * other key as one flag. Params must stay flat for this: a key is a flag.
 */
import { parseJSON } from "@genesiscz/utils/json";
import type { Command } from "commander";
import type { ApiDescriptor, MethodDescriptor } from "./descriptor";
import { type JsonSchema, jsonSchemaOf } from "./render";

export interface CliOption {
    flags: string;
    description: string;
    defaultValue?: string;
}

export interface CliCommandsOptions {
    /**
     * The keys a method takes as words, in order (`spot <title>`). A last key written `refs...` takes every word that
     * follows, each of which may still hold several values with commas.
     */
    positional?: Partial<Record<string, readonly string[]>>;
    /** The method that runs when the first word names no command. */
    defaultMethod?: string;
    /** Flags that are not params (output format, request id): added to each command, passed to `run` as `extra`. */
    extra?: (method: MethodDescriptor) => CliOption[];
    run(method: string, params: Record<string, unknown>, extra: Record<string, unknown>): Promise<void>;
}

function kebab(key: string): string {
    return key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

function camel(flag: string): string {
    return flag.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

function kindOf(schema: JsonSchema): "boolean" | "number" | "array" | "object" | "string" {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];

    if (types.includes("boolean")) {
        return "boolean";
    }

    if (types.includes("array")) {
        return "array";
    }

    if (types.includes("object")) {
        return "object";
    }

    if (types.includes("integer") || types.includes("number")) {
        return "number";
    }

    return "string";
}

/** zod spells "a value or null" two ways; both read here as the schema of the value, which also takes null. */
function valueOrNull<T extends JsonSchema>(schema: T): T {
    const options = schema.anyOf;
    const value =
        options?.length === 2 && options.some((option) => option.type === "null")
            ? options.find((option) => option.type !== "null")
            : undefined;

    if (value === undefined || typeof value.type !== "string") {
        return schema;
    }

    const { anyOf: _anyOf, ...rest } = schema;
    return { ...value, ...rest, type: [value.type, "null"] } as T;
}

/** True for a key that takes a value or null: its `--no-<key>` flag sends the null. */
function takesNull(schema: JsonSchema): boolean {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    return types.includes("null") && kindOf(schema) !== "boolean";
}

function valuesOf(schema: JsonSchema): unknown[] | undefined {
    if (schema.enum !== undefined) {
        return schema.enum;
    }

    const items = Array.isArray(schema.items) ? schema.items[0] : schema.items;
    return items?.enum;
}

function describe(schema: JsonSchema & { description?: string }): string {
    const values = valuesOf(schema);
    const text = schema.description ?? "";
    return values !== undefined ? `${text}${text ? "; " : ""}${values.join("|")}` : text;
}

function coerce(schema: JsonSchema, raw: unknown): unknown {
    const kind = kindOf(schema);

    if (kind === "array" && Array.isArray(raw)) {
        return raw.flatMap((one) => coerce(schema, one));
    }

    if (kind === "array" && typeof raw === "string") {
        const items = Array.isArray(schema.items) ? schema.items[0] : schema.items;

        if (items?.type === "object" || items?.type === "array") {
            return parseJSON<unknown>(raw) ?? raw;
        }

        return raw
            .split(",")
            .map((v) => v.trim())
            .filter((v) => v.length > 0)
            .map((v) => coerce(items ?? {}, v));
    }

    if (kind === "object" && typeof raw === "string") {
        return parseJSON<unknown>(raw) ?? raw;
    }

    if (kind === "boolean" && (raw === "true" || raw === "false")) {
        return raw === "true";
    }

    if (kind === "number" && typeof raw === "string") {
        return Number(raw);
    }

    return raw;
}

/** Adds one command per method to `program` and returns them by method name, so a door can add subcommands. */
export function toCliCommands(api: ApiDescriptor, program: Command, options: CliCommandsOptions): Map<string, Command> {
    const commands = new Map<string, Command>();

    for (const method of api.methods) {
        const schema = jsonSchemaOf(method.params);
        const properties = Object.fromEntries(
            Object.entries(schema.properties ?? {}).map(([key, property]) => [key, valueOrNull(property)])
        ) as Record<string, JsonSchema & { description?: string }>;
        const required = new Set(schema.required ?? []);
        const named = options.positional?.[method.name] ?? [];
        const words = named.map((word) => word.replace(/\.\.\.$/, ""));
        const command = program
            .command(method.name, { isDefault: options.defaultMethod === method.name })
            .description(method.doc);

        for (const [index, word] of words.entries()) {
            const property = properties[word] ?? {};
            const variadic = named[index] !== word;
            const many = !variadic && kindOf(property) === "array";
            command.argument(
                required.has(word) ? `<${named[index]}>` : `[${named[index]}]`,
                `${describe(property)}${many ? " (comma-separated)" : ""}`
            );
        }

        for (const [key, property] of Object.entries(properties)) {
            if (words.includes(key)) {
                continue;
            }

            const kind = kindOf(property);
            const delimiters = valuesOf(property) !== undefined ? ["[", "]"] : ["<", ">"];
            const valueName = kind === "array" ? `${key},…` : key;
            const flag =
                kind === "boolean"
                    ? `--${kebab(key)} [true|false]`
                    : `--${kebab(key)} ${delimiters[0]}${valueName}${delimiters[1]}`;

            if (required.has(key) && kind !== "boolean") {
                command.requiredOption(flag, describe(property));
            } else {
                command.option(flag, describe(property));
            }

            if (takesNull(property)) {
                command.option(`--no-${kebab(key)}`, `clear ${key}`);
            }
        }

        const extras = options.extra?.(method) ?? [];
        const extraKeys = new Set<string>();

        for (const extra of extras) {
            command.option(extra.flags, extra.description, extra.defaultValue);
            const long = /--([a-z][a-z-]*)/.exec(extra.flags)?.[1];

            if (long !== undefined) {
                extraKeys.add(camel(long));
            }
        }

        command.action(async (...args: unknown[]) => {
            const opts = (args[words.length] ?? {}) as Record<string, unknown>;
            const params: Record<string, unknown> = {};
            const extra: Record<string, unknown> = {};

            words.forEach((word, index) => {
                if (args[index] !== undefined) {
                    params[word] = coerce(properties[word] ?? {}, args[index]);
                }
            });

            for (const [key, value] of Object.entries(opts)) {
                if (extraKeys.has(key)) {
                    extra[key] = value;
                } else if (properties[key] !== undefined && value === false && takesNull(properties[key])) {
                    params[key] = null;
                } else if (properties[key] !== undefined) {
                    const values = valuesOf(properties[key]);

                    if (value === true && values !== undefined) {
                        command.error(`--${kebab(key)} needs a value: ${values.join(", ")}.`);
                    }

                    params[key] = coerce(properties[key], value);
                }
            }

            await options.run(method.name, params, extra);
        });
        commands.set(method.name, command);
    }

    return commands;
}
