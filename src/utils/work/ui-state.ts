/**
 * Durable UI state in work.db (ADR 0058): one row per namespaced key, with a revision for a guarded write. A surface
 * keeps its own keys (`web.`, later `mac.`); a key that more than one surface shares is named by its domain
 * (`work.templates`). A write here makes no journal entry and starts no sync.
 */
import type { Database } from "bun:sqlite";
import { SafeJSON } from "@genesiscz/utils/json";

export interface UiStateEntry {
    value: unknown;
    rev: number;
}

/** A surface or domain, a dot, then one or more name parts: `web.settings`, `work.templates`. */
const KEY = /^[a-z][a-z0-9]*(\.[A-Za-z0-9_-]+)+$/;
/** About 512 KB of JSON per key: settings and views are small; a value this large is a bug of its writer. */
export const UI_STATE_MAX_CHARS = 512 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasVersion(value: unknown): boolean {
    return isRecord(value) && typeof value.v === "number";
}

/** A list key's reader: a bare array (v0) becomes `{ v: 1, <field>: array }`. */
function listReader(field: string): (value: unknown) => unknown {
    return (value) => (hasVersion(value) ? value : { v: 1, [field]: Array.isArray(value) ? value : [] });
}

/**
 * The reader of each known key: it accepts every older shape and answers the newest. v0 is the shape a browser kept
 * in localStorage before the server had the key. A key with no reader comes back as it was stored.
 */
const READERS: Record<string, (value: unknown) => unknown> = {
    "web.settings": (value) =>
        hasVersion(value) ? value : { v: 1, global: isRecord(value) ? value : {}, projects: {} },
    "web.views": listReader("views"),
    "web.favorites": listReader("items"),
    "web.recents": listReader("items"),
    "work.templates": listReader("templates"),
    /** The looks of the labels, `{ v: 1, kinds }` nested by kind and then value; a bare object is the kinds map. */
    "web.labels": (value) => (hasVersion(value) ? value : { v: 1, kinds: isRecord(value) ? value : {} }),
    /** The recent searches of the web, newest first, `{ v: 1, items: [{ q, ts }] }`; a bare list is the items. */
    "web.searches": listReader("items"),
};

export function isUiStateKey(key: string): boolean {
    return KEY.test(key);
}

/**
 * The layer a key lives in: the store's (`ui_state`, every caller of today) or one person's (`person_ui_state`, the
 * methods myGet and mySet). Both layers have the same keys, readers and revisions.
 */
type Layer = { person: null } | { person: string };

const STORE_LAYER: Layer = { person: null };

/** The values of these keys, each read up to its newest shape; null for a key nobody wrote. */
export function uiGet(db: Database, keys: readonly string[]): Record<string, UiStateEntry | null> {
    return getIn(db, STORE_LAYER, keys);
}

/** uiGet on the rows of one person. */
export function personUiGet(
    db: Database,
    person: string,
    keys: readonly string[]
): Record<string, UiStateEntry | null> {
    return getIn(db, { person }, keys);
}

function getIn(db: Database, layer: Layer, keys: readonly string[]): Record<string, UiStateEntry | null> {
    const wanted = SafeJSON.stringify([...new Set(keys)], { strict: true });
    const rows =
        layer.person === null
            ? db
                  .query<{ key: string; value: string; rev: number }, [string]>(
                      "SELECT key, value, rev FROM ui_state WHERE key IN (SELECT value FROM json_each(?))"
                  )
                  .all(wanted)
            : db
                  .query<{ key: string; value: string; rev: number }, [string, string]>(
                      "SELECT key, value, rev FROM person_ui_state WHERE person = ? AND key IN (SELECT value FROM json_each(?))"
                  )
                  .all(layer.person, wanted);
    const found = new Map(rows.map((row) => [row.key, row]));
    const out: Record<string, UiStateEntry | null> = {};

    for (const key of keys) {
        const row = found.get(key);

        if (row === undefined) {
            out[key] = null;
            continue;
        }

        const stored: unknown = SafeJSON.parse(row.value, { strict: true });
        out[key] = { value: READERS[key]?.(stored) ?? stored, rev: row.rev };
    }

    return out;
}

export type UiSetOutcome =
    | { ok: true; rev: number }
    | { ok: false; code: "REV_CONFLICT"; rev: number; changedTs?: string }
    | { ok: false; code: "BAD_KEY" | "TOO_LARGE"; message: string };

/**
 * Writes one key under the write lock. `ifRev` is the revision the caller read (0 for a key it found absent); another
 * write since refuses this one and writes nothing. A dry run checks and rolls back.
 */
export function uiSet(db: Database, input: UiSetInput): UiSetOutcome {
    return setIn(db, STORE_LAYER, input);
}

/** uiSet on the rows of one person. */
export function personUiSet(db: Database, person: string, input: UiSetInput): UiSetOutcome {
    return setIn(db, { person }, input);
}

export interface UiSetInput {
    key: string;
    value: unknown;
    ifRev?: number;
    now: string;
    dryRun?: boolean;
}

function setIn(db: Database, layer: Layer, input: UiSetInput): UiSetOutcome {
    if (!isUiStateKey(input.key)) {
        return {
            ok: false,
            code: "BAD_KEY",
            message: `${input.key} is not a namespaced key such as web.settings or work.templates.`,
        };
    }

    const text = SafeJSON.stringify(input.value ?? null, { strict: true });

    if (text.length > UI_STATE_MAX_CHARS) {
        return {
            ok: false,
            code: "TOO_LARGE",
            message: `The value of ${input.key} has ${text.length} characters; the limit is ${UI_STATE_MAX_CHARS}.`,
        };
    }

    db.run("BEGIN IMMEDIATE");

    try {
        const held =
            layer.person === null
                ? db
                      .query<{ rev: number; updated_ts: string }, [string]>(
                          "SELECT rev, updated_ts FROM ui_state WHERE key = ?"
                      )
                      .get(input.key)
                : db
                      .query<{ rev: number; updated_ts: string }, [string, string]>(
                          "SELECT rev, updated_ts FROM person_ui_state WHERE person = ? AND key = ?"
                      )
                      .get(layer.person, input.key);
        const rev = held?.rev ?? 0;

        if (input.ifRev !== undefined && input.ifRev !== rev) {
            db.run("ROLLBACK");
            return { ok: false, code: "REV_CONFLICT", rev, ...(held ? { changedTs: held.updated_ts } : {}) };
        }

        if (layer.person === null) {
            db.run(
                `INSERT INTO ui_state (key, value, rev, updated_ts) VALUES (?, ?, ?, ?)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, rev = excluded.rev, updated_ts = excluded.updated_ts`,
                [input.key, text, rev + 1, input.now]
            );
        } else {
            db.run(
                `INSERT INTO person_ui_state (person, key, value, rev, updated_ts) VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(person, key) DO UPDATE SET value = excluded.value, rev = excluded.rev, updated_ts = excluded.updated_ts`,
                [layer.person, input.key, text, rev + 1, input.now]
            );
        }

        db.run(input.dryRun === true ? "ROLLBACK" : "COMMIT");
        return { ok: true, rev: rev + 1 };
    } catch (error) {
        db.run("ROLLBACK");
        throw error;
    }
}
