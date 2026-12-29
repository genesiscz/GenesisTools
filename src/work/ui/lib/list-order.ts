/**
 * The refs of the open view in the order it shows them, so an item's detail can read "3 / 12" and walk them. A view
 * publishes what it shows and does not clear it when it closes: the item's own page still walks it. A page that
 * publishes no order forgets the last one, so the item page never walks a list the person did not come from.
 */
import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";

interface ListOrder {
    scope: string;
    refs: readonly string[];
}

export interface ListOrderView {
    refs: readonly string[];
    /** The place of a ref, from 0; -1 when the list does not hold it. */
    index(ref: string): number;
}

let current: ListOrder = { scope: "", refs: [] };
const listeners = new Set<() => void>();

function same(one: readonly string[], other: readonly string[]): boolean {
    return one.length === other.length && one.every((ref, at) => ref === other[at]);
}

/** The last publish wins. An empty list of another scope is ignored, so a view that goes away cannot wipe the open one. */
export function publishListOrder(scope: string, refs: readonly string[]): void {
    if (scope !== current.scope && refs.length === 0) {
        return;
    }

    if (scope === current.scope && same(current.refs, refs)) {
        return;
    }

    current = { scope, refs: [...refs] };

    for (const listener of listeners) {
        listener();
    }
}

/** Drops the order, so the item page shows no place and no walk until a view publishes again. */
export function forgetListOrder(): void {
    if (current.refs.length === 0 && current.scope === "") {
        return;
    }

    current = { scope: "", refs: [] };

    for (const listener of listeners) {
        listener();
    }
}

/**
 * Forgets the order when the page or the view changes. It runs as a layout effect, so it ends before the new view's own
 * publish. Undefined keeps the order (the item page).
 */
export function useForgetListOrder(key: string | undefined): void {
    useLayoutEffect(() => {
        if (key !== undefined) {
            forgetListOrder();
        }
    }, [key]);
}

export function listOrderRefs(): readonly string[] {
    return current.refs;
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function useListOrder(): ListOrderView {
    const refs = useSyncExternalStore(subscribe, listOrderRefs, listOrderRefs);
    return useMemo(() => ({ refs, index: (ref: string) => refs.indexOf(ref) }), [refs]);
}

let wanted: string | undefined;

/** The ref a view must put its cursor on when it comes back (the item page's way back to its row). */
export function wantRow(ref: string | undefined): void {
    wanted = ref;
}

export function wantedRow(): string | undefined {
    return wanted;
}

/** Ends a request for a row; a newer request for another row stays. */
export function dropWantedRow(ref: string): void {
    if (wanted === ref) {
        wanted = undefined;
    }
}
