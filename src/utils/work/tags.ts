/**
 * The tag registry (ADR 0057). A tag stays a word in `items.tags`; the `tags` table adds facts about the word: whether
 * it is saved, its colour, a note and the project it belongs to ("" = every project). Usages are counted at read time,
 * case-insensitively, so no counter can drift. A rename, a merge and a delete rewrite the items through ordinary edits.
 */
import type { Database } from "bun:sqlite";
import { ITEM_STATES, isDerivedTag, isOneOf, isOpenState } from "./model/vocab";

export interface TagRow {
    name: string;
    saved: boolean;
    /** "" = every project; a project name = that project only. */
    scope: string;
    color?: string;
    note?: string;
    /** Items that carry it in any spelling, closed items included. */
    usages: number;
    /** Of those, items in an open state. */
    open: number;
    /** The other spellings in use ("Perf", "PERF"). */
    variants: string[];
    projects: string[];
}

export interface TagQuery {
    project?: string;
    q?: string;
    all?: boolean;
    limit?: number;
}

interface RegistryRow {
    scope: string;
    name: string;
    saved: number;
    color: string | null;
    note: string | null;
}

interface UsageRow {
    id: string;
    project: string;
    state: string;
    tag: string;
}

interface Usage {
    items: Set<string>;
    open: Set<string>;
    spellings: Map<string, number>;
    projects: Set<string>;
}

/** The one comparison key of a tag: tags compare case-insensitively everywhere. */
export function tagKey(tag: string): string {
    return tag.trim().toLowerCase();
}

function usagesOf(db: Database, project: string | undefined): Map<string, Usage> {
    const rows = db
        .query<UsageRow, [string | null]>(
            `SELECT items.id AS id, items.project AS project, items.state AS state, j.value AS tag
             FROM items, json_each(items.tags) AS j
             WHERE json_valid(items.tags) AND typeof(j.value) = 'text' AND (?1 IS NULL OR items.project = ?1)`
        )
        .all(project ?? null);
    const byKey = new Map<string, Usage>();

    for (const row of rows) {
        if (isDerivedTag(row.tag)) {
            continue;
        }

        const key = tagKey(row.tag);
        let usage = byKey.get(key);

        if (usage === undefined) {
            usage = { items: new Set(), open: new Set(), spellings: new Map(), projects: new Set() };
            byKey.set(key, usage);
        }

        usage.items.add(row.id);

        if (isOneOf(ITEM_STATES, row.state) && isOpenState(row.state)) {
            usage.open.add(row.id);
        }

        usage.spellings.set(row.tag, (usage.spellings.get(row.tag) ?? 0) + 1);
        usage.projects.add(row.project);
    }

    return byKey;
}

/** The spelling most items use; a tie goes to the first in code-point order, so the answer is stable. */
function topSpelling(spellings: ReadonlyMap<string, number>): string | undefined {
    let best: { name: string; n: number } | undefined;

    for (const [name, n] of spellings) {
        if (best === undefined || n > best.n || (n === best.n && name < best.name)) {
            best = { name, n };
        }
    }

    return best?.name;
}

function registryOf(db: Database, project: string | undefined): RegistryRow[] {
    return db
        .query<RegistryRow, [string | null]>(
            "SELECT scope, name, saved, color, note FROM tags WHERE ?1 IS NULL OR scope IN ('', ?1) ORDER BY scope, name"
        )
        .all(project ?? null);
}

/** One registry row per key: the project's own row before the global one when a project is asked for. */
function registryByKey(rows: readonly RegistryRow[], project: string | undefined): Map<string, RegistryRow> {
    const byKey = new Map<string, RegistryRow>();
    const rank = (row: RegistryRow) => (project !== undefined && row.scope === project ? 0 : row.scope === "" ? 1 : 2);

    for (const row of rows) {
        const key = tagKey(row.name);
        const held = byKey.get(key);

        if (held === undefined || rank(row) < rank(held)) {
            byKey.set(key, row);
        }
    }

    return byKey;
}

/** Every tag of the registry and of the items, one row per case-insensitive name. */
function allTags(db: Database, project: string | undefined): TagRow[] {
    const usages = usagesOf(db, project);
    const registry = registryByKey(registryOf(db, project), project);
    const keys = new Set([...usages.keys(), ...registry.keys()]);
    const rows: TagRow[] = [];

    for (const key of keys) {
        const usage = usages.get(key);
        const stored = registry.get(key);
        const name = stored?.name ?? topSpelling(usage?.spellings ?? new Map()) ?? key;
        const projects = new Set(usage?.projects ?? []);

        if (stored !== undefined && stored.scope !== "") {
            projects.add(stored.scope);
        }

        rows.push({
            name,
            saved: stored?.saved === 1,
            scope: stored?.scope ?? "",
            ...(stored?.color ? { color: stored.color } : {}),
            ...(stored?.note ? { note: stored.note } : {}),
            usages: usage?.items.size ?? 0,
            open: usage?.open.size ?? 0,
            variants: [...(usage?.spellings.keys() ?? [])].filter((spelling) => spelling !== name).sort(),
            projects: [...projects].sort(),
        });
    }

    return rows;
}

/**
 * The tags read. No q and no all: saved tags only. With q: every tag whose name or spelling holds q, saved first, then
 * by usages. all: every tag in the same order.
 */
export function listTags(db: Database, query: TagQuery = {}): TagRow[] {
    const q = query.q?.trim().toLowerCase() ?? "";
    const rows = allTags(db, query.project).filter((row) => {
        if (q !== "") {
            return [row.name, ...row.variants].some((spelling) => spelling.toLowerCase().includes(q));
        }

        return query.all === true || row.saved;
    });
    rows.sort(
        (a, b) =>
            Number(b.saved) - Number(a.saved) ||
            b.usages - a.usages ||
            a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
    );
    return query.limit !== undefined ? rows.slice(0, query.limit) : rows;
}

/** One tag by name in any spelling, or null when neither the registry nor an item knows it. */
export function findTag(db: Database, name: string, project?: string): TagRow | null {
    const key = tagKey(name);
    return allTags(db, project).find((row) => tagKey(row.name) === key) ?? null;
}

/**
 * The spelling a write stores: the registry's spelling, else the spelling most items use, else the typed one. The list
 * keeps one tag per case-insensitive name, in the given order.
 */
export function canonicalTags(db: Database, tags: readonly string[], project: string | undefined): string[] {
    const typed = tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0);

    if (typed.length === 0) {
        return [];
    }

    const registry = registryByKey(registryOf(db, project), project);
    const usages = usagesOf(db, undefined);
    const seen = new Set<string>();
    const out: string[] = [];

    for (const tag of typed) {
        const key = tagKey(tag);

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        out.push(
            isDerivedTag(tag)
                ? tag
                : (registry.get(key)?.name ?? topSpelling(usages.get(key)?.spellings ?? new Map()) ?? tag)
        );
    }

    return out;
}

/** The tags of an item after a rename (`to`) or a delete (`null`) of `from`, one tag per case-insensitive name. */
export function retagged(tags: readonly string[], from: string, to: string | null): string[] {
    const fromKey = tagKey(from);
    const seen = new Set<string>();
    const out: string[] = [];

    for (const tag of tags) {
        const next = tagKey(tag) === fromKey ? to : tag;

        if (next === null || seen.has(tagKey(next))) {
            continue;
        }

        seen.add(tagKey(next));
        out.push(next);
    }

    return out;
}

/** The items that carry `name` in any spelling, in one project or in all. */
export function taggedItems(db: Database, name: string, project?: string): string[] {
    const usage = usagesOf(db, project).get(tagKey(name));
    return usage === undefined ? [] : [...usage.items].sort();
}

export interface TagSetInput {
    name: string;
    scope?: string;
    saved?: boolean;
    color?: string | null;
    note?: string | null;
}

/** The registry row of one tag in exactly this scope, in any spelling. */
function registryRow(db: Database, name: string, scope: string): RegistryRow | undefined {
    return db
        .query<RegistryRow, [string]>("SELECT scope, name, saved, color, note FROM tags WHERE scope = ?1")
        .all(scope)
        .find((row) => tagKey(row.name) === tagKey(name));
}

/** The registry facts of one tag in one scope; no row is a tag nobody saved, coloured or noted. */
export function tagFacts(
    db: Database,
    name: string,
    scope: string
): { saved: boolean; color: string | null; note: string | null } {
    const row = registryRow(db, name, scope);
    return { saved: row?.saved === 1, color: row?.color || null, note: row?.note || null };
}

/** Adds or changes the registry row of one tag in one scope. A different spelling of the same name respells the row. */
export function setTag(db: Database, input: TagSetInput, now: string): void {
    const scope = input.scope ?? "";
    const name = input.name.trim();
    const held = registryRow(db, name, scope);
    const saved = input.saved ?? held?.saved === 1;
    const color = input.color === undefined ? (held?.color ?? null) : input.color;
    const note = input.note === undefined ? (held?.note ?? null) : input.note;

    if (held === undefined) {
        db.run(
            "INSERT INTO tags (scope, name, saved, color, note, created_ts, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [scope, name, saved ? 1 : 0, color, note, now, now]
        );
        return;
    }

    db.run("UPDATE tags SET name = ?, saved = ?, color = ?, note = ?, updated_ts = ? WHERE scope = ? AND name = ?", [
        name,
        saved ? 1 : 0,
        color,
        note,
        now,
        scope,
        held.name,
    ]);
}

/**
 * The registry side of a rename: each row of `from` (in the project's scope, or in every scope) takes the name `to`.
 * Where `to` already has a row in that scope, the two merge: `to` keeps its colour and note and is saved when
 * either was.
 */
export function renameInRegistry(
    db: Database,
    input: { from: string; to: string; project?: string; now: string }
): void {
    const rows = db
        .query<RegistryRow, []>("SELECT scope, name, saved, color, note FROM tags")
        .all()
        .filter((row) => input.project === undefined || row.scope === input.project);

    for (const row of rows) {
        if (tagKey(row.name) !== tagKey(input.from)) {
            continue;
        }

        const target = rows.find(
            (other) => other.scope === row.scope && other !== row && tagKey(other.name) === tagKey(input.to)
        );

        if (target === undefined) {
            db.run("UPDATE tags SET name = ?, updated_ts = ? WHERE scope = ? AND name = ?", [
                input.to,
                input.now,
                row.scope,
                row.name,
            ]);
            continue;
        }

        db.run("UPDATE tags SET saved = ?, color = ?, note = ?, updated_ts = ? WHERE scope = ? AND name = ?", [
            Math.max(row.saved, target.saved),
            target.color ?? row.color,
            target.note ?? row.note,
            input.now,
            target.scope,
            target.name,
        ]);
        db.run("DELETE FROM tags WHERE scope = ? AND name = ?", [row.scope, row.name]);
    }
}

/** The registry side of a delete: the rows of `name` in the project's scope, or in every scope. */
export function deleteFromRegistry(db: Database, input: { name: string; project?: string }): void {
    const rows = db.query<RegistryRow, []>("SELECT scope, name, saved, color, note FROM tags").all();

    for (const row of rows) {
        if (tagKey(row.name) === tagKey(input.name) && (input.project === undefined || row.scope === input.project)) {
            db.run("DELETE FROM tags WHERE scope = ? AND name = ?", [row.scope, row.name]);
        }
    }
}
