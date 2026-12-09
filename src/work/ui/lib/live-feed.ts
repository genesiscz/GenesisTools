/**
 * One event stream per browser, shared by every tab of the dashboard. A browser opens at most six HTTP/1.1
 * connections to one host, and an open stream holds one of them for good: with one stream per tab, the seventh tab
 * waited for a free connection and loaded nothing. One tab holds a Web Lock and the stream, and passes each event to
 * the other tabs over a BroadcastChannel. When that tab closes, the browser releases the lock and the next tab opens
 * the stream.
 */

export type FeedStatus = "open" | "connecting" | "closed";

export type FeedMessage =
    | { kind: "hello"; data: string }
    | { kind: "changed"; data: string }
    | { kind: "status"; status: FeedStatus }
    | { kind: "ask" };

const STREAM_URL = "/api/work/events";
const CHANNEL_NAME = "work-live";
const LOCK_NAME = "work-live-stream";

function isFeedMessage(value: unknown): value is FeedMessage {
    if (typeof value !== "object" || value === null) {
        return false;
    }

    const kind: unknown = Reflect.get(value, "kind");
    return kind === "hello" || kind === "changed" || kind === "status" || kind === "ask";
}

function statusOf(source: EventSource): FeedStatus {
    if (source.readyState === EventSource.OPEN) {
        return "open";
    }

    return source.readyState === EventSource.CLOSED ? "closed" : "connecting";
}

/** Opens the stream in this tab and sends each event to `emit`. Returns the function that closes it. */
function openStream(emit: (message: FeedMessage) => void): () => void {
    const source = new EventSource(STREAM_URL);
    const forward = (kind: "hello" | "changed") => (event: Event) => {
        if (event instanceof MessageEvent && typeof event.data === "string") {
            emit({ kind, data: event.data });
        }
    };

    source.onopen = () => emit({ kind: "status", status: "open" });
    // The browser connects again by itself, unless the stream is closed for good.
    source.onerror = () => emit({ kind: "status", status: statusOf(source) });
    source.addEventListener("hello", forward("hello"));
    source.addEventListener("changed", forward("changed"));
    emit({ kind: "status", status: statusOf(source) });
    return () => source.close();
}

/** Subscribes this tab to the shared stream. Returns the function that unsubscribes it. */
export function openWorkFeed(onMessage: (message: FeedMessage) => void): () => void {
    if (typeof BroadcastChannel === "undefined" || typeof navigator === "undefined" || !navigator.locks) {
        return openStream(onMessage);
    }

    const channel = new BroadcastChannel(CHANNEL_NAME);
    const abort = new AbortController();
    let leading: { status: FeedStatus; stop: () => void } | null = null;

    channel.onmessage = (event: MessageEvent) => {
        if (!isFeedMessage(event.data)) {
            return;
        }

        if (event.data.kind === "ask") {
            if (leading !== null) {
                channel.postMessage({ kind: "status", status: leading.status } satisfies FeedMessage);
            }

            return;
        }

        if (leading === null) {
            onMessage(event.data);
        }
    };

    navigator.locks
        .request(LOCK_NAME, { signal: abort.signal }, () => {
            return new Promise<void>((release) => {
                if (abort.signal.aborted) {
                    release();
                    return;
                }

                const lead = { status: "connecting" as FeedStatus, stop: () => {} };
                leading = lead;
                const stopStream = openStream((message) => {
                    if (message.kind === "status") {
                        lead.status = message.status;
                    }

                    onMessage(message);
                    channel.postMessage(message);
                });
                lead.stop = () => {
                    stopStream();
                    release();
                };
            });
        })
        .catch((error: unknown) => {
            // An abort while this tab waits for the lock is the normal end of a follower.
            if (!(error instanceof DOMException && error.name === "AbortError")) {
                console.debug("[work] the shared event stream failed", error);
            }
        });

    // A follower asks the tab that holds the stream how it is; that tab answers with its status.
    channel.postMessage({ kind: "ask" } satisfies FeedMessage);
    onMessage({ kind: "status", status: "connecting" });

    return () => {
        abort.abort();
        leading?.stop();
        leading = null;
        channel.close();
    };
}
