/**
 * What the owner watches (M3-23): the watched items, the items below a watched epic or feature, and their titles.
 * One `watching` read, one `show` per watched item and one `outline` per watched item that has children.
 */
import { workQuery } from "@app/work/ui/lib/hooks";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { watchScope } from "./notices";

/** Watched items read one by one; a longer watch list keeps the first ones. */
export const WATCHED_READ = 40;
const BELOW_LIMIT = 2000;

export interface WatchedTitle {
    title: string;
    project: string;
    state: string;
}

export interface WatchScope {
    refs: string[];
    /** The watched items and every item below one. */
    scope: Set<string>;
    /** Each item's parent in the read subtrees. */
    above: Map<string, string | null>;
    titles: Map<string, WatchedTitle>;
    ready: boolean;
    error: unknown;
}

export function useWatchScope(enabled = true): WatchScope {
    const watching = useQuery({ ...workQuery("watching", {}), enabled });
    const refs = watching.data?.items ?? [];
    const shows = useQueries({
        queries: refs.slice(0, WATCHED_READ).map((ref) => ({ ...workQuery("show", { ref }), retry: false, enabled })),
    });
    const containers = shows.flatMap((read) =>
        read.data !== undefined && read.data.children.length > 0
            ? [{ ref: read.data.item.id, project: read.data.item.project }]
            : []
    );
    const below = useQueries({
        queries: containers.map((container) => ({
            ...workQuery(
                "outline",
                { project: container.project, root: container.ref, depth: 32, closed: true, limit: BELOW_LIMIT },
                { project: container.project }
            ),
            retry: false,
            enabled,
        })),
    });
    const showKey = shows.map((read) => read.dataUpdatedAt).join(",");
    const belowKey = below.map((read) => read.dataUpdatedAt).join(",");
    const refKey = refs.join(",");

    // The keys stand for the query results, which are new arrays on every render.
    return useMemo(() => {
        const above = new Map<string, string | null>();
        const titles = new Map<string, WatchedTitle>();

        for (const read of shows) {
            const item = read.data?.item;

            if (item !== undefined) {
                titles.set(item.id, { title: item.title, project: item.project, state: item.state });
            }
        }

        for (const read of below) {
            for (const node of read.data?.nodes ?? []) {
                above.set(node.ref, node.above);

                if (!titles.has(node.ref)) {
                    titles.set(node.ref, { title: node.title, project: node.project, state: node.state });
                }
            }
        }

        return {
            refs,
            scope: watchScope(refs, above),
            above,
            titles,
            ready: watching.data !== undefined && shows.every((read) => !read.isPending),
            error: watching.error ?? null,
        };
    }, [refKey, showKey, belowKey, watching.data, watching.error]);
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
