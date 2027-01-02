/**
 * fable-replace — THE SHORT REQUEST. A caller writes one edit the way it thinks of it, `{ file, find, replace }`, and
 * this module turns it into the FileEdit JSON that `editsFromJson` checks field by field. Only shapes with exactly one
 * meaning are turned; anything else keeps its key, so the strict reader refuses it by name.
 */

import { FableReplaceError } from "./internal";

type JsonObject = Record<string, unknown>;

/** The keys of one op when it is written flat, beside `file` or without a `kind` in `ops`. */
export const FLAT_OP_KEYS = [
    "kind",
    "label",
    "optional",
    "find",
    "replace",
    "all",
    "count",
    "expect",
    "expected",
    "at",
    "flags",
    "wholeLines",
    "insertAfter",
    "insertBefore",
    "text",
    "append",
    "anchor",
    "occurrence",
    "from",
    "to",
    "keepFrom",
    "keepTo",
    "containing",
    "matching",
    "scope",
    "content",
    "expectSha256",
    "symbol",
    "heading",
    "part",
    "was",
] as const;

/** The words of other edit tools, and the usual slips. Each has one meaning here, so it is taken for that. */
const OP_ALIASES: Record<string, string> = {
    old: "find",
    oldText: "find",
    oldString: "find",
    old_string: "find",
    search: "find",
    new: "replace",
    newText: "replace",
    newString: "replace",
    new_string: "replace",
    replacement: "replace",
    with: "replace",
    after: "insertAfter",
    before: "insertBefore",
    line: "at",
    replaceAll: "all",
    replace_all: "all",
    soft: "optional",
};
const FILE_ALIASES: Record<string, string> = {
    path: "file",
    filePath: "file",
    file_path: "file",
    edits: "ops",
    changes: "ops",
    create: "createWith",
    rename: "renameTo",
};
const HINTS: Record<string, string> = { ...OP_ALIASES, ...FILE_ALIASES, op: "ops" };

/** The key a caller most likely meant, as the end of a refusal; empty when nothing is close. */
export const keyHint = (key: string): string => (Object.hasOwn(HINTS, key) ? `; did you mean "${HINTS[key]}"?` : "");

const refuse = (path: string, problem: string): never => {
    throw new FableReplaceError(`edits JSON: ${path} ${problem}`, 2);
};

const isObject = (value: unknown): value is JsonObject =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** Moves the value of `from` to `to`; two different values for one meaning are refused. */
const rename = (op: JsonObject, { from, to, path }: { from: string; to: string; path: string }): void => {
    if (op[from] === undefined) {
        return;
    }

    if (op[to] !== undefined && op[to] !== op[from]) {
        refuse(path, `has both ${to} (${JSON.stringify(op[to])}) and ${from} (${JSON.stringify(op[from])}): keep one`);
    }

    op[to] = op[from];
    delete op[from];
};

/** The words of `aliases` as the keys they stand for. */
const plainKeys = (value: JsonObject, aliases: Record<string, string>, path: string): JsonObject => {
    const plain: JsonObject = { ...value };
    for (const [from, to] of Object.entries(aliases)) {
        rename(plain, { from, to, path });
    }

    return plain;
};

/** `{ symbol, part, replace }`, `{ heading, append }` and `{ insertBefore: { symbol }, text }` as one op of a named place. */
const expandPlace = (op: JsonObject, path: string): JsonObject | null => {
    const side = (["insertBefore", "insertAfter"] as const).find((key) => isObject(op[key]));
    if (op.symbol === undefined && op.heading === undefined && side === undefined) {
        return null;
    }

    if ((op.kind !== undefined && op.kind !== "place") || op.find !== undefined) {
        refuse(path, "names a place (symbol or heading) and also another op: one op does one thing, so write two ops");
    }

    const place: JsonObject = { ...op, kind: "place" };
    rename(place, { from: "at", to: "atLine", path });
    if (side === undefined) {
        return place;
    }

    const { symbol, heading, at, ...unknown } = op[side] as JsonObject;
    if (Object.keys(unknown).length > 0 || (symbol === undefined) === (heading === undefined)) {
        refuse(`${path}.${side}`, "takes the text of a line, { symbol } or { heading }");
    }

    const key = side === "insertBefore" ? "before" : "after";
    // The spread below would drop the one that is outside, and the text would go to another place than was said.
    const twice = ["symbol", "heading"].find((one) => place[one] !== undefined);
    if (twice !== undefined || (at !== undefined && place.atLine !== undefined && place.atLine !== at)) {
        refuse(path, `has ${twice ?? "at"} beside ${side} too: name the place and the text once`);
    }

    delete place[side];
    delete place.text;
    return { ...place, symbol, heading, atLine: at ?? place.atLine, [key]: op.text };
};
/** One op in the short form, as the op object with a `kind` that the strict reader knows. */
const expandOp = (value: unknown, path: string): unknown => {
    if (!isObject(value)) {
        return value;
    }

    const op = plainKeys(value, OP_ALIASES, path);
    const place = expandPlace(op, path);
    if (place !== null) {
        return place;
    }

    for (const side of ["insertAfter", "insertBefore"] as const) {
        // A `kind: "insertAfter"` op carries `anchor`; only the key form is short.
        if (op[side] === undefined) {
            continue;
        }

        if (op.find !== undefined || op.kind !== undefined || op.anchor !== undefined) {
            refuse(path, `mixes ${side} with another op: one op does one thing, so write two ops`);
        }

        op.kind = side === "insertAfter" ? "insertLinesAfter" : "insertLinesBefore";
        op.anchor = op[side];
        delete op[side];
        // The op ends the text with a line ending of its own; "whole lines\n" would leave an empty line under them.
        if (typeof op.text === "string") {
            op.text = op.text.replace(/\r?\n$/, "");
        }
    }

    if (op.append !== undefined && op.kind === undefined) {
        if (op.find !== undefined || op.text !== undefined) {
            refuse(path, "mixes append with another op: one op does one thing, so write two ops");
        }

        op.kind = "append";
        op.text = op.append;
        delete op.append;
    }

    if (op.kind === undefined && isObject(op.find)) {
        op.kind = "regex";
    }

    if (op.kind === "regex") {
        if (typeof op.find === "string") {
            op.find = { source: op.find, ...(op.flags === undefined ? {} : { flags: op.flags }) };
            delete op.flags;
        }

        // A regex takes every match unless it says how many, so a number stays as the guard it is.
        if (op.all === true) {
            delete op.all;
        }

        if (op.count === "all") {
            delete op.count;
        }

        rename(op, { from: "count", to: "expect", path });
        rename(op, { from: "expected", to: "expect", path });
        return op;
    }

    if (op.kind === undefined || op.kind === "replace" || op.kind === "fuzzy") {
        if (op.all === true && op.count === undefined) {
            op.count = "all";
        }

        if (op.all === true || op.all === false) {
            delete op.all;
        }

        rename(op, { from: "expect", to: "count", path });
        rename(op, { from: "expected", to: "count", path });
        return op;
    }

    rename(op, { from: "expected", to: "expect", path });
    return op;
};

/** One item of `edits`: a FileEdit, or a file with the keys of one op beside it. */
const expandItem = (value: unknown, path: string): unknown => {
    // A move names two files and no op, so it has a reader of its own.
    if (!isObject(value) || value.move !== undefined) {
        return value;
    }

    const file: JsonObject = {};
    const op: JsonObject = {};
    for (const [key, field] of Object.entries(plainKeys(plainKeys(value, FILE_ALIASES, path), OP_ALIASES, path))) {
        const flat = FLAT_OP_KEYS.some((known) => known === key);
        (flat ? op : file)[key] = field;
    }

    if (Object.keys(op).length === 0) {
        return Array.isArray(file.ops)
            ? { ...file, ops: file.ops.map((one, index) => expandOp(one, `${path}.ops[${index}]`)) }
            : file;
    }

    if (file.ops !== undefined) {
        refuse(
            path,
            `has ops and also ${Object.keys(op).join(", ")}: put that op into ops, or send it as its own item`
        );
    }

    return { ...file, ops: [expandOp(op, path)] };
};

/** The `edits` value of a request, one item or a list, as FileEdit JSON for `editsFromJson`. */
export const expandEdits = (value: unknown): unknown => {
    if (isObject(value)) {
        return [expandItem(value, "[0]")];
    }

    return Array.isArray(value) ? value.map((item, index) => expandItem(item, `[${index}]`)) : value;
};
