/**
 * The live link of a tab to the store. The server reports every change of the journal on one event stream; the tab
 * marks the queries stale that the changed items can touch, and drops the report of a write it made itself, because
 * that write already refreshed its own queries.
 */
import { isOwnRequest } from "@app/work/ui/lib/api";
import { workKeys } from "@app/work/ui/lib/hooks";
import { SafeJSON } from "@genesiscz/utils/json";
import type { WorkChange } from "@genesiscz/utils/work/store/feed";
import type { OutlineResult } from "@genesiscz/utils/work/tree";
import { type Query, type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

export type LiveStatus = "connecting" | "live" | "offline";

/** Changes that arrive within this time mark the queries stale once. A burst of agent writes is one read. */
export const LIVE_SETTLE_MS = 400;

/** True when every change of the report came from a write of this tab. */
export function isEcho(change: Pick<WorkChange, "requests" | "unnamed">): boolean {
    return change.unnamed === 0 && change.requests.length > 0 && change.requests.every(isOwnRequest);
}

function touches(query: Query, items: readonly string[]): boolean {
    // Only the detail of one item can be told apart: it stays fresh when its data names none of the changed ids.
    if (query.queryKey[1] !== "show" || query.state.data === undefined) {
        return true;
    }

    const text = SafeJSON.stringify(query.state.data);
    return items.some((item) => text.includes(item));
}

/** Marks stale every work query that a change of these items can touch. */
export function invalidateWork(client: QueryClient, items: readonly string[]): void {
    void client.invalidateQueries({ queryKey: workKeys.all, predicate: (query) => touches(query, items) });
}

/** One report of the stream: dropped as an echo, or the queries it touches are marked stale. */
export function applyWorkChange(client: QueryClient, change: WorkChange): "echo" | "stale" {
    if (isEcho(change)) {
        return "echo";
    }

    invalidateWork(client, change.items);
    return "stale";
}

function parseEvent<T>(event: Event): T | null {
    if (!(event instanceof MessageEvent) || typeof event.data !== "string") {
        return null;
    }

    try {
        return SafeJSON.parse(event.data, { strict: true });
    } catch (error) {
        console.debug("[work] an event that is not JSON", error);
        return null;
    }
}

/** How many of the changed items a loaded outline holds: the ones a person may be looking at. */
export function changedOnScreen(client: QueryClient, items: readonly string[]): number {
    const changed = new Set(items);
    const seen = new Set<string>();

    for (const [, outline] of client.getQueriesData<OutlineResult>({ queryKey: workKeys.of("outline") })) {
        for (const node of outline?.nodes ?? []) {
            if (changed.has(node.ref)) {
                seen.add(node.ref);
            }
        }
    }

    return seen.size;
}

export interface LiveWorkOptions {
    /** Called for each report of a change that another surface made. */
    onRemoteChange?: (change: WorkChange) => void;
}

/** Keeps this tab's queries in step with the store, and says whether the stream is open. */
export function useLiveWork(options: LiveWorkOptions = {}): LiveStatus {
    const client = useQueryClient();
    const [status, setStatus] = useState<LiveStatus>("connecting");
    const onRemoteChange = useRef(options.onRemoteChange);

    useEffect(() => {
        onRemoteChange.current = options.onRemoteChange;
    }, [options.onRemoteChange]);

    useEffect(() => {
        const source = new EventSource("/api/work/events");
        let seq: number | null = null;
        let waiting = new Set<string>();
        let timer: ReturnType<typeof setTimeout> | undefined;

        const flush = () => {
            timer = undefined;
            const items = [...waiting];
            waiting = new Set();
            invalidateWork(client, items);
        };

        // The browser says when the network goes and comes back; the stream itself can stay open for a while (W3-11).
        const onOffline = () => setStatus("offline");
        const onOnline = () => setStatus(source.readyState === EventSource.OPEN ? "live" : "connecting");
        window.addEventListener("offline", onOffline);
        window.addEventListener("online", onOnline);

        if (!navigator.onLine) {
            setStatus("offline");
        }

        source.onopen = () => setStatus(navigator.onLine ? "live" : "offline");
        // The browser connects again by itself, unless the stream is closed for good.
        source.onerror = () => setStatus(source.readyState === EventSource.CLOSED ? "offline" : "connecting");

        source.addEventListener("hello", (event) => {
            const hello = parseEvent<{ seq: number }>(event);

            if (hello === null) {
                return;
            }

            // A hello after a gap: changes were missed while the stream was down.
            if (seq !== null && hello.seq !== seq) {
                void client.invalidateQueries({ queryKey: workKeys.all });
            }

            seq = hello.seq;
        });

        source.addEventListener("changed", (event) => {
            const change = parseEvent<WorkChange>(event);

            if (change === null) {
                return;
            }

            seq = change.seq;

            if (isEcho(change)) {
                return;
            }

            for (const item of change.items) {
                waiting.add(item);
            }

            timer ??= setTimeout(flush, LIVE_SETTLE_MS);
            onRemoteChange.current?.(change);
        });

        return () => {
            source.close();
            clearTimeout(timer);
            window.removeEventListener("offline", onOffline);
            window.removeEventListener("online", onOnline);
        };
    }, [client]);

    return status;
}
