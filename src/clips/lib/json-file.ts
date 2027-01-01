import { existsSync, readFileSync, statSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { isObject, mapFields } from "@genesiscz/utils/object";
import { atomicWriteFileSync, preserveUnreadableFile } from "@genesiscz/utils/storage/atomic-file";
import { underLock } from "@genesiscz/utils/storage/under-lock";
import type { z } from "zod";
import { openPath, savedPath } from "./paths";

/** What the file holds and this version does not know was written by a newer one, so it stays. Rows are matched by id. */
export function keepUnknown(raw: unknown, known: unknown, next: unknown): unknown {
    if (Array.isArray(raw) && Array.isArray(known) && Array.isArray(next)) {
        return next.map((row) => {
            const at = isObject(row)
                ? raw.findIndex((old) => isObject(old) && old.id !== undefined && old.id === row.id)
                : -1;
            return at < 0 ? row : keepUnknown(raw[at], known[at], row);
        });
    }

    if (!isObject(raw) || !isObject(known) || !isObject(next)) {
        return next;
    }

    const merged: Record<string, unknown> = { ...next };

    for (const [key, value] of Object.entries(raw)) {
        if (key in next) {
            merged[key] = keepUnknown(value, known[key], next[key]);
        } else if (!(key in known)) {
            merged[key] = value;
        }
    }

    return merged;
}

export { underLock };

/**
 * The fields of the saved files that name a file: of a clip and its recording, of the edit's operations and items, of a
 * prepared draft, a cover, a job, a studio or compilation plan, and the profiles folder of config.json. Only these carry
 * the mark of the home. A new field that holds a path belongs here. Every other string is a person's words.
 */
const FILE_FIELDS: ReadonlySet<string> = new Set([
    ...["movie", "earlierMovie", "video", "cursor", "recording", "chat", "file", "path", "output"],
    ...["image", "logo", "matte", "picture", "png", "poster", "preview", "profilesDir"],
    // The picture of the game beside a cover. In a clip the same word is the name of the game, which is no path.
    "game",
]);

/** What the file holds, with its paths in this home; undefined when there is none. */
function rawOf(path: string): unknown {
    return existsSync(path)
        ? mapFields(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }), FILE_FIELDS, openPath)
        : undefined;
}

function checkedOf<S extends z.ZodType>(path: string, schema: S, raw: unknown): z.infer<S> {
    const parsed = schema.safeParse(raw);

    if (!parsed.success) {
        const [issue] = parsed.error.issues;
        throw new Error(`${path} does not fit its schema: ${issue?.path.join(".")} ${issue?.message}`);
    }

    return parsed.data;
}

/** The checked content of a file, or undefined when there is none. A file that does not fit its schema throws. */
export function readJsonFile<S extends z.ZodType>(path: string, schema: S): z.infer<S> | undefined {
    const raw = rawOf(path);
    return raw === undefined ? undefined : checkedOf(path, schema, raw);
}

/** A file that can be made again: one of another version counts as not there. */
export function readCacheFile<S extends z.ZodType>(path: string, schema: S, version: number): z.infer<S> | undefined {
    const raw = rawOf(path);
    return isObject(raw) && raw.version === version ? checkedOf(path, schema, raw) : undefined;
}

/** The files that this process wrote last, as it left them. */
const written = new Map<string, string>();
const MOST_WRITTEN = 2_000;

function stampOf(path: string): string | null {
    const file = statSync(path, { throwIfNoEntry: false });
    return file ? `${file.ino}:${file.size}:${file.mtimeMs}` : null;
}

/** Nobody else wrote this file since this process did, so a watch on the folder has nothing to tell. */
export function isOwnWrite(path: string): boolean {
    const stamp = stampOf(path);
    return stamp !== null && written.get(path) === stamp;
}

/** What was there before a write. A file that is no JSON any more is kept aside, because it may be the only copy. */
function beforeWrite(path: string): unknown {
    try {
        return rawOf(path);
    } catch (error) {
        if (!(error instanceof SyntaxError)) {
            throw error;
        }

        preserveUnreadableFile(path, error);
        return undefined;
    }
}

/**
 * Replaces the content of a file as a whole. A field that this version does not know stays, and a path below the clips
 * folder is saved without its home. For a change of what is there, use `changeJsonFile`.
 */
export function writeJsonFile<S extends z.ZodType>(path: string, schema: S, value: z.input<S>): z.infer<S> {
    const checked = schema.parse(value);
    const raw = beforeWrite(path);
    const known = raw === undefined ? undefined : schema.safeParse(raw).data;
    const next = known === undefined ? checked : keepUnknown(raw, known, checked);
    atomicWriteFileSync(path, `${SafeJSON.stringify(mapFields(next, FILE_FIELDS, savedPath), null, 2)}\n`);

    if (written.size >= MOST_WRITTEN) {
        written.clear();
    }

    written.set(path, stampOf(path) ?? "");
    return checked;
}

/** Read, change and write as one step, so that two programs that change one file at once lose nothing. */
export function changeJsonFile<S extends z.ZodType>(
    path: string,
    schema: S,
    change: (now: z.infer<S> | undefined) => z.input<S>
): z.infer<S> {
    return underLock(path, () => writeJsonFile(path, schema, change(readJsonFile(path, schema))));
}

/** One file of a list: its content, or why it cannot be read. */
export type ReadRow<T> = { ok: true; path: string; value: T } | { ok: false; path: string; why: string };

/**
 * A list never fails as a whole for one file. "read" is the reader of today, which throws on a file that does not fit
 * (a state that only a newer version knows). A missing file is left out; a file that does not fit becomes a row that the
 * window shows as "cannot be read", with its path.
 */
export function readEach<T>(paths: readonly string[], read: (path: string) => T | undefined): ReadRow<T>[] {
    return paths.flatMap((path): ReadRow<T>[] => {
        try {
            const value = read(path);
            return value === undefined ? [] : [{ ok: true, path, value }];
        } catch (error) {
            return [{ ok: false, path, why: error instanceof Error ? error.message : String(error) }];
        }
    });
}
