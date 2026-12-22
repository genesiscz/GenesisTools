import type { PlacementKind } from "@ext/placement";
import { useSyncExternalStore } from "react";

/** Where the content script put the panel; the React tree stays mounted while this changes. */
let current: PlacementKind = "rail";
const listeners = new Set<() => void>();

let notice: string | null = null;

export function setPageNotice(next: string | null): void {
    if (next === notice) {
        return;
    }

    notice = next;

    for (const listener of listeners) {
        listener();
    }
}

export function usePageNotice(): string | null {
    return useSyncExternalStore(subscribe, () => notice);
}

export function setPanelPlacement(next: PlacementKind): void {
    if (next === current) {
        return;
    }

    current = next;

    for (const listener of listeners) {
        listener();
    }
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function usePanelPlacement(): PlacementKind {
    return useSyncExternalStore(subscribe, () => current);
}
