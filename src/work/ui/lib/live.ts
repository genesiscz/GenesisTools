/**
 * The live link of a tab to the store. The server reports every change of the journal on one event stream; the tab
 * marks the queries stale that the changed items can touch, and drops the report of a write it made itself, because
 * that write already refreshed its own queries. A hidden tab only notes what changed and reads when it shows again;
 * what it still shows meanwhile (the count in its title) is read at most once in HIDDEN_READ_MS.
 */
import { isOwnRequest } from "@app/work/ui/lib/api";
import { MINE_KEY, workKeys } from "@app/work/ui/lib/hooks";
import { type FeedStatus, openWorkFeed } from "@app/work/ui/lib/live-feed";
import { invalidateWork } from "@app/work/ui/lib/subjects";
import { SafeJSON } from "@genesiscz/utils/json";
import type { WorkChange } from "@genesiscz/utils/work/store/feed";
import type { WorkSubject } from "@genesiscz/utils/work/store/subjects";
import type { OutlineResult } from "@genesiscz/utils/work/tree";
import { type QueryClient, type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

export type LiveStatus = "connecting" | "live" | "offline";

/**
 * Failed tries in a row before the mark says the server is not reachable: about 9 s at the browser's own retry of 3 s,
 * where "Connecting" used to stay for good while the server was stopped (X-11).
 */
export const OFFLINE_AFTER_FAILURES = 3;

/** What the connection mark says beside its state: since when the server has not answered, the tries, and a retry. */
export interface LiveDetail {
    /** The state of the stream, for a mark that has no hand in the live hook (the status bar). */
    status: LiveStatus;
    downSince: number | null;
    failures: number;
    retry: () => void;
    /** The server serves a newer build of the page than the one this tab runs. */
    newBuild: boolean;
}

/** The build this tab runs; undefined on the dev server, which reloads the page itself. */
const OWN_BUILD: string | undefined = import.meta.env.VITE_WORK_BUILD;

/** True when the server names a build and this tab runs another one. */
export function isOtherBuild(served: string | undefined, own: string | undefined): boolean {
    return served !== undefined && own !== undefined && served !== own;
}

const DETAIL_NONE: LiveDetail = {
    status: "connecting",
    downSince: null,
    failures: 0,
    retry: () => {},
    newBuild: false,
};
// One per tab: the live hook writes it, the mark reads it.
let detailNow: LiveDetail = DETAIL_NONE;
const detailListeners = new Set<() => void>();

function setLiveDetail(next: LiveDetail): void {
    if (
        next.status === detailNow.status &&
        next.downSince === detailNow.downSince &&
        next.failures === detailNow.failures &&
        next.retry === detailNow.retry &&
        next.newBuild === detailNow.newBuild
    ) {
        return;
    }

    detailNow = next;

    for (const listener of detailListeners) {
        listener();
    }
}

function subscribeDetail(listener: () => void): () => void {
    detailListeners.add(listener);
    return () => {
        detailListeners.delete(listener);
    };
}

/** Since when the stream has been down, how many tries failed, and the retry now (for the connection mark). */
export function useLiveDetail(): LiveDetail {
    return useSyncExternalStore(
        subscribeDetail,
        () => detailNow,
        () => detailNow
    );
}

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

/** The reports that arrive within one settle time, taken together as what the next read has to cover. */
export function changeBatch() {
    let items = new Set<string>();
    let subjects = new Set<WorkSubject>();
    // A report with no subjects: everything is stale then, whatever the others name.
    let untold = false;
    let pending = false;

    return {
        add(change: WorkChange): void {
            pending = true;

            for (const item of [...change.items, ...(change.watched ?? [])]) {
                items.add(item);
            }

            untold ||= change.subjects === undefined;

            for (const subject of change.subjects ?? []) {
                subjects.add(subject);
            }
        },
        /** True when a report waits, also one that names no item. */
        get pending(): boolean {
            return pending;
        },
        take(): { items: string[]; subjects: WorkSubject[] | undefined } {
            const taken = { items: [...items], subjects: untold ? undefined : [...subjects] };
            items = new Set();
            subjects = new Set();
            untold = false;
            pending = false;
            return taken;
        },
    };
}

/** What the journal does not hold: the feed counts its changes, so a report of one can be missed with no trace. */
const OUTSIDE_SUBJECTS: WorkSubject[] = ["watches", "tags", "sprints", "settings"];

/**
 * The report that stands for what a tab missed while it was away, from the count it saw last and the count of the
 * hello. Null when nothing was missed, for a new tab, and with an older server that sends no count.
 */
export function missedOutside(seen: number | null, hello: { seq: number; outside?: number }): WorkChange | null {
    if (seen === null || hello.outside === undefined || hello.outside === seen) {
        return null;
    }

    return { seq: hello.seq, items: [], requests: [], unnamed: 1, subjects: OUTSIDE_SUBJECTS };
}

/** One report of the stream: dropped as an echo, or the queries it touches are marked stale. */
export function applyWorkChange(client: QueryClient, change: WorkChange): "echo" | "stale" {
    if (isEcho(change)) {
        return "echo";
    }

    const batch = changeBatch();
    batch.add(change);
    invalidateWork(client, batch.take());
    return "stale";
}

/**
 * Follows what the signed-in person may do, as the stream says it: `changed` is its own event, a hello after a gap
 * names the access of now. A change reads `about` and the person again, which never go stale by themselves.
 */
export function accessFollower(client: QueryClient): (access: string | null, changed: boolean) => void {
    let seen: string | null | undefined;
    return (access, changed) => {
        if (changed || (seen !== undefined && access !== seen)) {
            void client.invalidateQueries({ queryKey: workKeys.of("about") });
            void client.invalidateQueries({ queryKey: MINE_KEY });
        }

        seen = access;
    };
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
        let outside: number | null = null;
        let stream: FeedStatus = "connecting";
        let failures = 0;
        let downSince: number | null = null;
        // The feed opens below; a retry before it is open does nothing.
        let retry = (): void => {};
        const retryNow = (): void => retry();
        const batch = changeBatch();
        let missed = false;
        let newBuild = false;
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
                batch.take();
                void client.invalidateQueries({ queryKey: workKeys.all });
                return;
            }

            invalidateWork(client, batch.take());
        };

        const onShown = () => {
            if (document.visibilityState !== "hidden" && (missed || batch.pending)) {
                clearTimeout(timer);
                flush();
            }
        };

        document.addEventListener("visibilitychange", onShown);

        const show = () => {
            if (!navigator.onLine) {
                downSince ??= Date.now();
                setStatus("offline");
                setLiveDetail({ status: "offline", downSince, failures, retry: retryNow, newBuild });
                return;
            }

            const down = stream === "closed" || failures >= OFFLINE_AFTER_FAILURES;
            const status = stream === "open" ? "live" : down ? "offline" : "connecting";
            setStatus(status);
            setLiveDetail({
                status,
                downSince: stream === "open" ? null : downSince,
                failures,
                retry: retryNow,
                newBuild,
            });
        };

        // The browser says when the network goes and comes back; the stream itself can stay open for a while (W3-11).
        window.addEventListener("offline", show);
        window.addEventListener("online", show);
        show();

        const followAccess = accessFollower(client);
        const onAccess = (data: string) => {
            const told = parseData<{ access: string | null }>(data);

            if (told !== null) {
                followAccess(told.access, true);
            }
        };

        const noteBuild = (build: string | undefined) => {
            if (isOtherBuild(build, OWN_BUILD) !== newBuild) {
                newBuild = !newBuild;
                show();
            }
        };

        const onHello = (data: string) => {
            const hello = parseData<{ seq: number; outside?: number; access?: string | null; build?: string }>(data);

            if (hello === null) {
                return;
            }

            followAccess(hello.access ?? null, false);
            noteBuild(hello.build);

            // A hello after a gap (or from a new tab that took the stream over): changes were missed meanwhile.
            if (seq !== null && hello.seq !== seq) {
                missed = true;
                timer ??= setTimeout(flush, LIVE_SETTLE_MS);
            }

            const unheard = missedOutside(outside, hello);

            if (unheard !== null) {
                batch.add(unheard);
                timer ??= setTimeout(flush, LIVE_SETTLE_MS);
            }

            seq = hello.seq;
            outside = hello.outside ?? outside;
        };

        const onChanged = (data: string) => {
            const change = parseData<WorkChange>(data);

            if (change === null) {
                return;
            }

            seq = change.seq;
            outside = change.outside ?? outside;

            if (isEcho(change)) {
                return;
            }

            batch.add(change);
            timer ??= setTimeout(flush, LIVE_SETTLE_MS);
            onRemoteChange.current?.(change);
        };

        const feed = openWorkFeed((message) => {
            if (message.kind === "status") {
                stream = message.status;
                failures = message.status === "open" ? 0 : (message.failures ?? failures);
                downSince = message.status === "open" ? null : failures > 0 ? (downSince ?? Date.now()) : downSince;
                show();
            } else if (message.kind === "hello") {
                onHello(message.data);
            } else if (message.kind === "build") {
                noteBuild(parseData<{ build?: string }>(message.data)?.build);
            } else if (message.kind === "access") {
                onAccess(message.data);
            } else if (message.kind === "changed") {
                onChanged(message.data);
            }
        });

        retry = feed.retry;

        return () => {
            feed.close();
            setLiveDetail(DETAIL_NONE);
            clearTimeout(timer);
            hiddenRead.cancel();
            document.removeEventListener("visibilitychange", onShown);
            window.removeEventListener("offline", show);
            window.removeEventListener("online", show);
        };
    }, [client]);

    return status;
}
