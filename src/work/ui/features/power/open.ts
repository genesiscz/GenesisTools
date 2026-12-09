/**
 * The power dialogs (W11) open through this, from the command menu, a key, a button or another dialog: paste many
 * items, duplicate or follow up an item, split it, convert its type, hand items off, and spot a thing seen. One host
 * (`PowerHost`, mounted beside the create dialog) listens and shows the one asked for.
 */
import { useSyncExternalStore } from "react";

import type { SplitSource } from "./split";

export type DuplicateMode = "duplicate" | "follow-up" | "recheck";

export type PowerRequest =
    | { kind: "paste"; project?: string; parent?: string; text?: string }
    | { kind: "duplicate"; ref: string; mode: DuplicateMode }
    /** `selection`: the text picked with a right click, whose lines start picked. */
    | { kind: "split"; ref: string; selection?: string; source?: SplitSource }
    | { kind: "convert"; ref: string; to?: string }
    | { kind: "handoff"; refs: string[]; mode: "new" | "add" }
    | { kind: "merge"; refs: string[] }
    | { kind: "spot"; project?: string; title?: string }
    /** Snooze an item until a day, or move or end its snooze (w_5ijkz4x5). */
    | { kind: "snooze"; ref: string };

let current: PowerRequest | null = null;
const listeners = new Set<() => void>();

function changed(next: PowerRequest | null): void {
    current = next;

    for (const listener of listeners) {
        listener();
    }
}

/** Opens one power dialog; a second request replaces the open one. */
export function openPower(request: PowerRequest): void {
    changed(request);
}

export function closePower(): void {
    changed(null);
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** The open request, or null. */
export function usePowerRequest(): PowerRequest | null {
    return useSyncExternalStore(
        subscribe,
        () => current,
        () => null
    );
}
