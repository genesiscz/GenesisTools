/**
 * The tag page as plain data (M3-1, M3-3, M3-18, M3-20): which rows a filter keeps, the words of a rename or delete
 * preview, the colours a tag may take, and the calls that take a rename, a merge or a delete back.
 */
import type { TagRow } from "@genesiscz/utils/work/tags";

export type TagShow = "all" | "saved" | "adhoc";

/** The colours a tag may take: the theme's chart tokens, so every theme draws them in its own palette. */
export const TAG_COLORS: readonly { value: string; label: string }[] = [
    { value: "var(--chart-1)", label: "Colour 1" },
    { value: "var(--chart-2)", label: "Colour 2" },
    { value: "var(--chart-3)", label: "Colour 3" },
    { value: "var(--chart-4)", label: "Colour 4" },
    { value: "var(--chart-5)", label: "Colour 5" },
    { value: "var(--destructive)", label: "Red" },
];

/** The comparison key of a tag: tags compare without case everywhere. */
export function tagKey(tag: string): string {
    return tag.trim().toLowerCase();
}

/** The rows a filter keeps, saved first, then by usages, then by name. */
export function visibleTags(rows: readonly TagRow[], show: TagShow, query: string): TagRow[] {
    const words = tagKey(query);
    return rows
        .filter((row) => (show === "saved" ? row.saved : show === "adhoc" ? !row.saved : true))
        .filter(
            (row) =>
                words.length === 0 ||
                tagKey(row.name).includes(words) ||
                row.variants.some((variant) => tagKey(variant).includes(words))
        )
        .sort((a, b) => Number(b.saved) - Number(a.saved) || b.usages - a.usages || a.name.localeCompare(b.name, "en"));
}

function items(count: number): string {
    return count === 1 ? "1 item" : `${count} items`;
}

/** What a rename does, from its dry run: a plain rename, a new spelling, or a merge into another tag. */
export function renamePreview(from: string, to: string, result: { items: number; merged: boolean }): string {
    if (tagKey(from) === tagKey(to)) {
        return result.items === 0
            ? `Every item already spells it "${to}".`
            : `${items(result.items)} change to the spelling "${to}".`;
    }

    if (result.merged) {
        return `Merges "${from}" into the existing tag "${to}": ${items(result.items)} change.`;
    }

    return `Renames "${from}" to "${to}" on ${items(result.items)}.`;
}

export function deletePreview(name: string, count: number): string {
    return count === 0
        ? `No item carries "${name}"; only its registry row goes.`
        : `Removes "${name}" from ${items(count)} and from the registry.`;
}

/** One item's tags before a write, so an undo can put them back exactly. */
export interface TaggedItem {
    ref: string;
    project: string;
    tags: string[];
}

/** The items that carry the tag in any spelling, from the outline nodes of every project. */
export function taggedItems(
    nodes: readonly { ref: string; project: string; tags: string[]; match: boolean; type: string }[],
    name: string
): TaggedItem[] {
    const key = tagKey(name);
    const seen = new Set<string>();
    const out: TaggedItem[] = [];

    for (const node of nodes) {
        if (!node.match || node.type === "project" || seen.has(node.ref)) {
            continue;
        }

        if (node.tags.some((tag) => tagKey(tag) === key)) {
            seen.add(node.ref);
            out.push({ ref: node.ref, project: node.project, tags: [...node.tags] });
        }
    }

    return out;
}

/**
 * The tags of an item after an undo: the spellings the write touched (`affected`) are as before it, and every other tag
 * is as it is now, so a tag someone else added or removed since stays added or removed.
 */
function restoredTags(before: readonly string[], now: readonly string[], affected: ReadonlySet<string>): string[] {
    const current = new Map(now.map((tag) => [tagKey(tag), tag]));
    const known = new Set(before.map(tagKey));
    const kept = before.flatMap((tag) => {
        const key = tagKey(tag);
        const still = affected.has(key) ? tag : current.get(key);
        return still === undefined ? [] : [still];
    });

    return [...kept, ...now.filter((tag) => !known.has(tagKey(tag)) && !affected.has(tagKey(tag)))];
}

/**
 * The edit calls that take a tag write back, one group per project (the web door writes per project). `now` holds each
 * item's tags as read at the undo; `names` are the tags the write was about.
 */
export function restoreCalls(
    before: readonly TaggedItem[],
    now: ReadonlyMap<string, readonly string[]>,
    names: readonly string[]
): [string, { method: "edit"; params: { ref: string; tags: string[] } }[]][] {
    const affected = new Set(names.map(tagKey));
    const groups = new Map<string, { method: "edit"; params: { ref: string; tags: string[] } }[]>();

    for (const item of before) {
        const group = groups.get(item.project) ?? [];
        const tags = restoredTags(item.tags, now.get(item.ref) ?? item.tags, affected);
        group.push({ method: "edit", params: { ref: item.ref, tags } });
        groups.set(item.project, group);
    }

    return [...groups.entries()];
}

/** The registry facts of a row, as the tagSet params that write them back. */
export function registryParams(row: TagRow): {
    name: string;
    scope: string;
    saved: boolean;
    color: string | null;
    note: string | null;
} {
    return { name: row.name, scope: row.scope, saved: row.saved, color: row.color ?? null, note: row.note ?? null };
}
