import type { RemoteItem } from "./types";

/**
 * The outside items with each parent before its children when both are in the batch, else in the order read. It walks
 * without recursion, so a chain of any depth fits, and a loop of parent keys ends where it closes.
 */
export function parentsFirst(remotes: readonly RemoteItem[]): RemoteItem[] {
    const byKey = new Map(remotes.map((remote) => [remote.remoteKey, remote]));
    const ordered: RemoteItem[] = [];
    const placed = new Set<string>();

    for (const remote of remotes) {
        const chain: RemoteItem[] = [];
        const path = new Set<string>();
        let next: RemoteItem | undefined = remote;

        while (next !== undefined && !placed.has(next.remoteKey) && !path.has(next.remoteKey)) {
            path.add(next.remoteKey);
            chain.push(next);
            next = typeof next.parentKey === "string" ? byKey.get(next.parentKey) : undefined;
        }

        for (const item of chain.reverse()) {
            placed.add(item.remoteKey);
            ordered.push(item);
        }
    }

    return ordered;
}
