/**
 * The live link of a tab to the store. The server reports every change of the journal on one event stream; the tab
 * marks the queries stale that the changed items can touch, and drops the report of a write it made itself, because
 * that write already refreshed its own queries. A hidden tab only notes what changed and reads when it shows again;
 * what it still shows meanwhile (the count in its title) is read at most once in HIDDEN_READ_MS.
 */
import { isOwnRequest } from "@app/work/ui/lib/api";
import { workKeys } from "@app/work/ui/lib/hooks";
import { type FeedStatus, openWorkFeed } from "@app/work/ui/lib/live-feed";
import { SafeJSON } from "@genesiscz/utils/json";
import type { WorkChange } from "@genesiscz/utils/work/store/feed";
import type { OutlineResult } from "@genesiscz/utils/work/tree";
import { type Query, type QueryClient, type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

export type LiveStatus = "connecting" | "live" | "offline";

/** Changes that arrive within this time mark the queries stale once. A burst of agent writes is one read. */
export const LIVE_SETTLE_MS = 400;

/** A hidden tab reads the queries its title needs at most once in this time, however many changes arrive. */
export const HIDDEN_READ_MS = 15_000;

/**
 * Runs at once, then at most once per `everyMs`: a call made inside that time is kept (one, not each) and runs when
 * the time is over, so the last change of a burst is never lost.
 */
export function pacedCall(run: () => void, everyMs: number): { call: () => void; cancel: () => void } {
    let last = Number.NEGATIVE_INFINITY;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const fire = () => {
        timer = undefined;
        last = Date.now();
        run();
    };

    return {
        call() {
            if (timer !== undefined) {
                return;
            }

            const wait = last + everyMs - Date.now();

            if (wait <= 0) {
                fire();
            } else {
                timer = setTimeout(fire, wait);
            }
        },
        cancel() {
            clearTimeout(timer);
            timer = undefined;
        },
    };
}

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

function parseData<T>(data: string): T | null {
    try {
        return SafeJSON.parse(data, { strict: true });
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
    /** The queries a hidden tab still shows (the count in its title): they stay fresh while nobody looks at the tab. */
    hiddenKeys?: readonly QueryKey[];
}

/** Keeps this tab's queries in step with the store, and says whether the stream is open. */
export function useLiveWork(options: LiveWorkOptions = {}): LiveStatus {
    const client = useQueryClient();
    const [status, setStatus] = useState<LiveStatus>("connecting");
    const onRemoteChange = useRef(options.onRemoteChange);

    const hiddenKeys = useRef(options.hiddenKeys);

    useEffect(() => {
        onRemoteChange.current = options.onRemoteChange;
    }, [options.onRemoteChange]);

    useEffect(() => {
        hiddenKeys.current = options.hiddenKeys;
    }, [options.hiddenKeys]);

    useEffect(() => {
        let seq: number | null = null;
        let stream: FeedStatus = "connecting";
        let waiting = new Set<string>();
        let missed = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const hiddenRead = pacedCall(() => {
            for (const queryKey of hiddenKeys.current ?? []) {
                void client.invalidateQueries({ queryKey, exact: true });
            }
        }, HIDDEN_READ_MS);

        const flush = () => {
            timer = undefined;

            // A tab that nobody looks at keeps what changed and reads once when it shows again. Agents write to the
            // journal all the time, and each change made every open tab read all its queries again: a hidden tab sent
            // 168 requests and read 8.9 MB in 30 s (2026-12-15). Its title stays true: the queries behind it are read.
            if (document.visibilityState === "hidden") {
                hiddenRead.call();
                return;
            }

            if (missed) {
                missed = false;
                waiting = new Set();
                void client.invalidateQueries({ queryKey: workKeys.all });
                return;
            }

            const items = [...waiting];
            waiting = new Set();
            invalidateWork(client, items);
        };

        const onShown = () => {
            if (document.visibilityState !== "hidden" && (missed || waiting.size > 0)) {
                clearTimeout(timer);
                flush();
            }
        };

        document.addEventListener("visibilitychange", onShown);

        const show = () => {
            if (!navigator.onLine) {
                setStatus("offline");
                return;
            }

            setStatus(stream === "open" ? "live" : stream === "closed" ? "offline" : "connecting");
        };

        // The browser says when the network goes and comes back; the stream itself can stay open for a while (W3-11).
        window.addEventListener("offline", show);
        window.addEventListener("online", show);
        show();

        const onHello = (data: string) => {
            const hello = parseData<{ seq: number }>(data);

            if (hello === null) {
                return;
            }

            // A hello after a gap (or from a new tab that took the stream over): changes were missed meanwhile.
            if (seq !== null && hello.seq !== seq) {
                missed = true;
                timer ??= setTimeout(flush, LIVE_SETTLE_MS);
            }

            seq = hello.seq;
        };

        const onChanged = (data: string) => {
            const change = parseData<WorkChange>(data);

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
        };

        const close = openWorkFeed((message) => {
            if (message.kind === "status") {
                stream = message.status;
                show();
            } else if (message.kind === "hello") {
                onHello(message.data);
            } else if (message.kind === "changed") {
                onChanged(message.data);
            }
        });

        return () => {
            close();
            clearTimeout(timer);
            hiddenRead.cancel();
            document.removeEventListener("visibilitychange", onShown);
            window.removeEventListener("offline", show);
            window.removeEventListener("online", show);
        };
    }, [client]);

    return status;
}
