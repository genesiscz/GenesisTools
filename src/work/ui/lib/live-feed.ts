/**
 * One event stream per browser, shared by every tab of the dashboard. A browser opens at most six HTTP/1.1
 * connections to one host, and an open stream holds one of them for good: with one stream per tab, the seventh tab
 * waited for a free connection and loaded nothing. One tab holds a Web Lock and the stream, and passes each event to
 * the other tabs over a BroadcastChannel. When that tab closes, the browser releases the lock and the next tab opens
 * the stream.
 */
import { whenServerBase } from "@app/work/ui/lib/connection";

export type FeedStatus = "open" | "connecting" | "closed";

export type FeedMessage =
    | { kind: "hello"; data: string }
    /** The newest hello again, for a tab that joins: read for its page build only, its `seq` is old. */
    | { kind: "build"; data: string }
    | { kind: "changed"; data: string }
    /** What the signed-in person may do changed. */
    | { kind: "access"; data: string }
    /** `failures`: the tries in a row that found no server, since the stream was last open. */
    | { kind: "status"; status: FeedStatus; failures?: number }
    | { kind: "ask" }
    /** A tab asks the tab that holds the stream to connect again now, instead of at the browser's next try. */
    | { kind: "retry" };

/** The shared stream of this tab: `close` ends this tab's part; `retry` connects the stream again now. */
export interface WorkFeed {
    close: () => void;
    retry: () => void;
}

const STREAM_URL = "/api/work/events";
const CHANNEL_NAME = "work-live";
const LOCK_NAME = "work-live-stream";

function isFeedMessage(value: unknown): value is FeedMessage {
    if (typeof value !== "object" || value === null) {
        return false;
    }

    const kind: unknown = Reflect.get(value, "kind");
    return (
        kind === "hello" ||
        kind === "build" ||
        kind === "changed" ||
        kind === "access" ||
        kind === "status" ||
        kind === "ask" ||
        kind === "retry"
    );
}

function statusOf(source: EventSource): FeedStatus {
    if (source.readyState === EventSource.OPEN) {
        return "open";
    }

    return source.readyState === EventSource.CLOSED ? "closed" : "connecting";
}

/**
 * Opens the stream in this tab and sends each event to `emit`. Returns the function that closes it. `failures` is the
 * count of failed tries so far: a retry that fails again goes on counting.
 */
function openStream(emit: (message: FeedMessage) => void, whenBase: typeof whenServerBase, from = 0): () => void {
    let source: EventSource | null = null;
    emit({ kind: "status", status: "connecting", failures: from });
    // The stream waits for the server of this tab: opened before, it stays on the page's origin for good.
    const cancel = whenBase(
        (base) => {
            source = connectStream(emit, base, from);
        },
        () => emit({ kind: "status", status: "closed", failures: from + 1 })
    );
    return () => {
        cancel();
        source?.close();
    };
}

function connectStream(emit: (message: FeedMessage) => void, base: string, from: number): EventSource {
    // Another server (a client build) needs its session cookie on the stream; the page's own server needs nothing.
    const source = new EventSource(`${base}${STREAM_URL}`, { withCredentials: base !== "" });
    const forward = (kind: "hello" | "changed" | "access") => (event: Event) => {
        if (event instanceof MessageEvent && typeof event.data === "string") {
            emit({ kind, data: event.data });
        }
    };

    let failures = from;
    source.onopen = () => {
        failures = 0;
        emit({ kind: "status", status: "open", failures });
    };
    // The browser connects again by itself, unless the stream is closed for good; each error is one failed try.
    source.onerror = () => {
        failures += 1;
        emit({ kind: "status", status: statusOf(source), failures });
    };
    source.addEventListener("hello", forward("hello"));
    source.addEventListener("changed", forward("changed"));
    source.addEventListener("access", forward("access"));
    emit({ kind: "status", status: statusOf(source), failures });
    return source;
}

/** Subscribes this tab to the shared stream. Returns its close and its retry. */
export function openWorkFeed(
    onMessage: (message: FeedMessage) => void,
    { whenBase = whenServerBase }: { whenBase?: typeof whenServerBase } = {}
): WorkFeed {
    if (typeof BroadcastChannel === "undefined" || typeof navigator === "undefined" || !navigator.locks) {
        let failures = 0;
        const emit = (message: FeedMessage): void => {
            if (message.kind === "status") {
                failures = message.failures ?? failures;
            }

            onMessage(message);
        };
        let stop = openStream(emit, whenBase);
        return {
            close: () => stop(),
            retry: () => {
                stop();
                stop = openStream(emit, whenBase, failures);
            },
        };
    }

    const channel = new BroadcastChannel(CHANNEL_NAME);
    const abort = new AbortController();
    let leading: {
        status: FeedStatus;
        failures: number;
        hello?: string;
        stop: () => void;
        restart: () => void;
    } | null = null;

    channel.onmessage = (event: MessageEvent) => {
        if (!isFeedMessage(event.data)) {
            return;
        }

        if (event.data.kind === "ask") {
            if (leading !== null) {
                channel.postMessage({
                    kind: "status",
                    status: leading.status,
                    failures: leading.failures,
                } satisfies FeedMessage);

                if (leading.hello !== undefined) {
                    channel.postMessage({ kind: "build", data: leading.hello } satisfies FeedMessage);
                }
            }

            return;
        }

        if (event.data.kind === "retry") {
            leading?.restart();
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

                const lead: NonNullable<typeof leading> = {
                    status: "connecting",
                    failures: 0,
                    stop: () => {},
                    restart: () => {},
                };
                leading = lead;
                const emit = (message: FeedMessage): void => {
                    if (message.kind === "status") {
                        lead.status = message.status;
                        lead.failures = message.failures ?? lead.failures;
                    } else if (message.kind === "hello") {
                        lead.hello = message.data;
                    }

                    onMessage(message);
                    channel.postMessage(message);
                };
                let stopStream = openStream(emit, whenBase);
                lead.stop = () => {
                    stopStream();
                    release();
                };
                lead.restart = () => {
                    stopStream();
                    stopStream = openStream(emit, whenBase, lead.failures);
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

    return {
        close: () => {
            abort.abort();
            leading?.stop();
            leading = null;
            channel.close();
        },
        retry: () => {
            if (leading !== null) {
                leading.restart();
            } else {
                channel.postMessage({ kind: "retry" } satisfies FeedMessage);
            }
        },
    };
}
