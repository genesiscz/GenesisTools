/**
 * What the owner watches (M3-23): the watched items, the items below a watched epic or feature, and their titles.
 * One `watching` read and one outline of every project.
 */
import { workQuery } from "@app/work/ui/lib/hooks";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

/** The most items one outline read gives; a store past it is cut, and the scope says so. */
const SCOPE_LIMIT = 20_000;

export interface WatchedTitle {
    title: string;
    project: string;
    state: string;
}

export interface WatchScope {
    refs: string[];
    /** The watched items and every item below one. */
    scope: Set<string>;
    /** One parent of each item: the first one that leads to a watched item, else the first one read. */
    above: Map<string, string | null>;
    titles: Map<string, WatchedTitle>;
    ready: boolean;
    /** True when the outline was cut, so items below a watched one may be missing. */
    partial: boolean;
    error: unknown;
}

type ScopeNode = Pick<OutlineNode, "ref" | "key" | "above" | "title" | "project" | "state">;

/**
 * What an outline says about the watched items: the parent and the title of every item, and what lies below them.
 * An item is listed once per place (under its epic, and under its handoff), so every place counts: its `key` is the
 * path from the root.
 */
export function scopeOfNodes(
    refs: readonly string[],
    nodes: readonly ScopeNode[]
): Pick<WatchScope, "scope" | "above" | "titles"> {
    const watched = new Set(refs);
    const scope = new Set(refs);
    const above = new Map<string, string | null>();
    const titles = new Map<string, WatchedTitle>();
    /** The items whose kept parent leads to a watched item. */
    const reached = new Set<string>();

    for (const node of nodes) {
        const below = node.key
            .split(">")
            .slice(0, -1)
            .some((ref) => watched.has(ref));

        if (below) {
            scope.add(node.ref);
        }

        if (!above.has(node.ref) || (below && !reached.has(node.ref))) {
            above.set(node.ref, node.above);
        }

        if (below) {
            reached.add(node.ref);
        }

        titles.set(node.ref, { title: node.title, project: node.project, state: node.state });
    }

    return { scope, above, titles };
}

export function useWatchScope(enabled = true): WatchScope {
    const watching = useQuery({ ...workQuery("watching", {}), enabled });
    const refs = watching.data?.items ?? [];
    // One read of every project's outline covers every watched item and everything below it, however long the list is.
    const tree = useQuery({
        ...workQuery("outline", { all: true, closed: true, depth: 32, limit: SCOPE_LIMIT }),
        retry: false,
        enabled: enabled && refs.length > 0,
    });
    const refKey = refs.join(",");

    // refKey stands for `refs`, which is a new array on every render.
    return useMemo(
        () => ({
            refs,
            ...scopeOfNodes(refs, tree.data?.nodes ?? []),
            ready: watching.data !== undefined && (refs.length === 0 || !tree.isPending),
            partial: tree.data?.truncated === true,
            error: watching.error ?? tree.error ?? null,
        }),
        [refKey, tree.data, tree.isPending, tree.error, watching.data, watching.error]
    );
}

/** The watched item a change of `item` belongs to: the item itself, or the nearest watched one above it. */
export function watchedRootOf(
    item: string,
    refs: readonly string[],
    above: ReadonlyMap<string, string | null>
): string | undefined {
    let at: string | null = item;
    const seen = new Set<string>();

    while (at !== null && !seen.has(at)) {
        if (refs.includes(at)) {
            return at;
        }

        seen.add(at);
        at = above.get(at) ?? null;
    }

    return undefined;
}
