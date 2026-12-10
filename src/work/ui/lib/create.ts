/**
 * The create dialog is opened through this from anywhere: a key, the command menu, an empty column, a child row. The
 * one dialog host listens; a request made before the host is on screen waits for it.
 */
import { useEffect, useState } from "react";

export interface CreatePrefill {
    project?: string;
    parent?: string;
    type?: string;
    state?: string;
    title?: string;
    tags?: string[];
    severity?: string;
    due?: string;
    /** Place the new item after this one in the manual order. */
    after?: string;
    /** A template id of "work.templates" or a built-in one; it fills the draft when the dialog opens (P17). */
    template?: string;
}

type CreateListener = (prefill: CreatePrefill) => void;

const listeners = new Set<CreateListener>();
let waiting: CreatePrefill | undefined;

/** Asks the create dialog to open with these fields filled. */
export function openCreate(prefill: CreatePrefill = {}): void {
    if (listeners.size === 0) {
        waiting = prefill;
        return;
    }

    for (const listener of listeners) {
        listener(prefill);
    }
}

/** Calls the listener for each request; a request that waited for a host arrives at once. */
export function onCreateRequest(listener: CreateListener): () => void {
    listeners.add(listener);

    if (waiting !== undefined) {
        const prefill = waiting;
        waiting = undefined;
        listener(prefill);
    }

    return () => listeners.delete(listener);
}

/** For the dialog host: the open request (null when closed) and the function that closes it. */
export function useCreateRequest(): [CreatePrefill | null, () => void] {
    const [request, setRequest] = useState<CreatePrefill | null>(null);

    useEffect(() => onCreateRequest((prefill) => setRequest({ ...prefill })), []);

    return [request, () => setRequest(null)];
}
