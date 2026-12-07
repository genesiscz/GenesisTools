/** The selected items, shared by every view and the bulk bar. It lives outside React, so a row re-renders alone. */
import { useSyncExternalStore } from "react";

const EMPTY: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
let selected: ReadonlySet<string> = EMPTY;
let anchor: string | undefined;

function commit(next: ReadonlySet<string>, nextAnchor: string | undefined): void {
    selected = next.size === 0 ? EMPTY : next;
    anchor = nextAnchor;

    for (const notify of listeners) {
        notify();
    }
}

function subscribe(notify: () => void): () => void {
    listeners.add(notify);
    return () => listeners.delete(notify);
}

export const selection = {
    get(): ReadonlySet<string> {
        return selected;
    },
    only(ref: string): void {
        commit(new Set([ref]), ref);
    },
    toggle(ref: string): void {
        const next = new Set(selected);

        if (!next.delete(ref)) {
            next.add(ref);
        }

        commit(next, ref);
    },
    /** Selects from the last picked row to `ref`, in the order the view shows (`ordered`). */
    range(ordered: readonly string[], ref: string): void {
        const from = anchor === undefined ? -1 : ordered.indexOf(anchor);
        const to = ordered.indexOf(ref);

        if (from === -1 || to === -1) {
            commit(new Set([...selected, ref]), ref);
            return;
        }

        const [low, high] = from < to ? [from, to] : [to, from];
        commit(new Set([...selected, ...ordered.slice(low, high + 1)]), anchor);
    },
    replace(refs: Iterable<string>): void {
        commit(new Set(refs), undefined);
    },
    clear(): void {
        commit(EMPTY, undefined);
    },
};

export function useSelection(): ReadonlySet<string> {
    return useSyncExternalStore(
        subscribe,
        () => selected,
        () => EMPTY
    );
}

export function useIsSelected(ref: string): boolean {
    return useSyncExternalStore(
        subscribe,
        () => selected.has(ref),
        () => false
    );
}
