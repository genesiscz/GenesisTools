import { resolve } from "node:path";
import { semaphore } from "@genesiscz/utils/eval-engine/semaphore";
import { logger } from "@genesiscz/utils/logger";
import { JSON_RPC_ERRORS, RpcError } from "@genesiscz/utils/rpc/errors";
import { startServiceHost } from "@genesiscz/utils/rpc/service-host";
import type { RpcCall, RpcConnection } from "@genesiscz/utils/rpc/socket-server";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { isPostId, isXTabMessage, X_TABS_AT_ONCE, type XTabRequest } from "./protocol";

const { log } = logger.scoped("browser-extension-x");
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");
/** The extension answers at once; it does not wait for the page. */
const REPLY_MS = 15_000;

export const X_TABS_PROTOCOL = 1;

/** The folder of the socket. It is closed to other users of this computer. */
export function xTabsDir(): string {
    return toolDataDir("browser-extension", "x-tabs");
}

/** One connection reads one post in one tab. */
interface Reader {
    tab: number | null;
    /** Aborted when the connection ends: a tab that opens after this belongs to nobody. */
    gone: AbortController;
}

export interface XTabsHost {
    /** A message of the extension. */
    receive(message: unknown): void;
    stop(reason: string): void;
    readonly stopped: Promise<string>;
}

/**
 * Lets the terminal read X posts in the browser this host was started by: a socket on one side, the extension's port
 * on the other. Null when another browser (or profile) of the user already does it.
 */
export async function hostXTabs(
    send: (message: unknown) => void,
    { dir = xTabsDir(), replyMs = REPLY_MS }: { dir?: string; replyMs?: number } = {}
): Promise<XTabsHost | null> {
    const waiting = new Map<number, { done: (data: unknown) => void; fail: (error: Error) => void }>();
    const places = semaphore(X_TABS_AT_ONCE);
    /** Opens that nobody waits for any more. A tab that comes of one is closed. */
    const lateOpens = new Set<number>();
    let nextId = 0;
    let openTabs = 0;

    /** `taken` runs at once when the answer comes, before the next message of the same batch is read. */
    const ask = (request: XTabRequest, taken?: (data: unknown) => void): Promise<unknown> => {
        const id = ++nextId;
        return new Promise<unknown>((done, fail) => {
            const timer = setTimeout(() => {
                waiting.delete(id);

                if (request.op === "open") {
                    lateOpens.add(id);
                }

                fail(new Error(`the extension did not answer "${request.op}" within ${replyMs / 1000} s`));
            }, replyMs);
            waiting.set(id, {
                done: (data) => {
                    clearTimeout(timer);
                    taken?.(data);
                    done(data);
                },
                fail: (error) => {
                    clearTimeout(timer);
                    fail(error);
                },
            });
            send({ id, ...request });
        });
    };

    const closeTab = async (tab: number): Promise<void> => {
        try {
            await ask({ op: "close", tab });
        } catch (error) {
            log.debug({ error, tab }, "a tab of a reader was already gone");
        } finally {
            openTabs--;
            places.release();
        }
    };

    const open = async (post: unknown, reader: Reader, cancelled: AbortSignal): Promise<void> => {
        if (!isPostId(post) || reader.tab !== null) {
            throw new RpcError(JSON_RPC_ERRORS.invalidParams, "open takes the id of an X post, once per connection");
        }

        const left = AbortSignal.any([reader.gone.signal, cancelled]);

        if (!(await places.acquire(left))) {
            throw new Error("the reader left before a tab was free");
        }

        openTabs++;
        let tab: unknown;

        try {
            tab = await ask({ op: "open", post }, (data) => {
                reader.tab = typeof data === "number" ? data : null;
            });

            if (typeof tab !== "number") {
                throw new Error("the extension opened no tab");
            }
        } catch (error) {
            openTabs--;
            places.release();
            throw error;
        }

        if (left.aborted) {
            // The end of the connection closes the tab too, when it came after the tab.
            if (reader.tab !== null) {
                reader.tab = null;
                await closeTab(tab);
            }

            throw new Error("the reader left while its tab opened");
        }
    };

    const call = async ({ method, params, connection, context }: RpcCall<Reader>): Promise<unknown> => {
        const reader = connection.state;

        if (method === "open") {
            await open(Object(params).post, reader, context.signal);
            return null;
        }

        const { tab } = reader;

        if (tab === null) {
            throw new RpcError(JSON_RPC_ERRORS.invalidParams, "this reader has no tab");
        }

        switch (method) {
            case "scroll":
                return ask({ op: "scroll", tab });
            case "signedIn":
                return ask({ op: "signedIn", tab });
            case "close":
                reader.tab = null;
                await closeTab(tab);
                return null;
            default:
                throw new RpcError(JSON_RPC_ERRORS.methodNotFound, `unknown method ${method}`);
        }
    };

    const started = await startServiceHost<Reader>({
        dir,
        label: "browser tabs service for X",
        logScope: "browser-extension-x",
        protocol: X_TABS_PROTOCOL,
        state: () => ({ tab: null, gone: new AbortController() }),
        call,
        onClose: ({ state }: RpcConnection<Reader>) => {
            state.gone.abort();

            if (state.tab !== null) {
                void closeTab(state.tab);
                state.tab = null;
            }
        },
        // The browser's port keeps it alive and ends it.
        idleMs: 0,
        // New code is taken between two reads: the extension starts the host again.
        sourceRoot: REPO_ROOT,
        keepAlive: { codeChange: () => openTabs > 0 },
    });

    if (started.status === "running") {
        return null;
    }

    const { host } = started;

    return {
        receive(message) {
            if (!isXTabMessage(message)) {
                log.warn("the extension sent an unknown message; ignored");
                return;
            }

            if ("event" in message) {
                const { event, ...answer } = message;
                host.connections.find((one) => one.state.tab === message.tab)?.notify(event, answer);
                return;
            }

            if (lateOpens.delete(message.id)) {
                if (message.ok && typeof message.data === "number") {
                    ask({ op: "close", tab: message.data }).catch((error: unknown) => {
                        log.debug({ error }, "a tab that opened too late could not be closed");
                    });
                }

                return;
            }

            const asked = waiting.get(message.id);
            waiting.delete(message.id);

            if (message.ok) {
                asked?.done(message.data);
            } else {
                asked?.fail(new Error(message.error));
            }
        },
        stop: (reason) => host.stop(reason),
        stopped: host.stopped,
    };
}
