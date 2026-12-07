/**
 * How the command menu asks the bulk bar to act. The bar owns the verbs, the drop question and the errors; the menu
 * lives in the shell, where no workspace props reach, so the two meet here.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";

export const BULK_VERBS = ["accept", "claim", "confirm", "tag", "drop"] as const;
export type BulkVerb = (typeof BULK_VERBS)[number];

export const BULK_VERB_LABEL: Record<BulkVerb, string> = {
    accept: "Accept",
    claim: "Claim",
    confirm: "Confirm",
    tag: "Tag",
    drop: "Drop",
};

const handlers = new Set<(verb: BulkVerb) => void>();
const watchers = new Set<() => void>();

function changed(): void {
    for (const notify of watchers) {
        notify();
    }
}

function subscribe(notify: () => void): () => void {
    watchers.add(notify);
    return () => watchers.delete(notify);
}

/** Asks the mounted bulk bar to run a verb on the selection. False when no bar is mounted. */
export function requestBulk(verb: BulkVerb): boolean {
    for (const handle of handlers) {
        handle(verb);
    }

    return handlers.size > 0;
}

/** Registers the bar that runs the verbs. One workspace mounts one bar. */
export function useBulkHandler(handler: (verb: BulkVerb) => void): void {
    const latest = useRef(handler);
    latest.current = handler;

    useEffect(() => {
        const handle = (verb: BulkVerb): void => latest.current(verb);
        handlers.add(handle);
        changed();

        return () => {
            handlers.delete(handle);
            changed();
        };
    }, []);
}

/** True while a bulk bar is mounted, so the menu offers the verbs only where they can run. */
export function useBulkReady(): boolean {
    return useSyncExternalStore(
        subscribe,
        () => handlers.size > 0,
        () => false
    );
}
