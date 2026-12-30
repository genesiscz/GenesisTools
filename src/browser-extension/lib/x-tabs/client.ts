import { logger } from "@genesiscz/utils/logger";
import { readLiveServiceEntry, type ServiceEntry } from "@genesiscz/utils/rpc/service-entry";
import { RpcSocketClient } from "@genesiscz/utils/rpc/socket-client";
import { xTabsDir } from "./host";
import { isXTabMessage, type XPageAnswer } from "./protocol";

const { log } = logger.scoped("browser-extension-x");
/** Other readers may use every tab for a while. */
const OPEN_MS = 3 * 60_000;

/** The host that a browser with the extension runs now, or undefined: no such browser, or x.com is not allowed there. */
export function xTabsService(dir = xTabsDir()): ServiceEntry | undefined {
    return readLiveServiceEntry(dir);
}

/** One background tab of the user's browser on one post. */
export interface XTab {
    onAnswer(listener: (answer: XPageAnswer) => void): () => void;
    scroll(): Promise<void>;
    signedIn(): Promise<boolean>;
    close(): Promise<void>;
}

/**
 * Opens a post in a background tab of the browser that runs the extension, and waits for a place when all tabs are in
 * use. Each tab has a connection of its own: the host answers the calls of one connection in order, so a read that waits
 * for a place would hold up the others, and a reader that dies takes its tab with it.
 */
export async function openXTab(post: string, signal: AbortSignal, dir = xTabsDir()): Promise<XTab> {
    const entry = xTabsService(dir);

    if (!entry) {
        throw new Error("no browser with the GenesisTools extension offers x.com now");
    }

    const client = await RpcSocketClient.connect({
        socket: entry.socket,
        logScope: "browser-extension-x",
        label: "GenesisTools extension",
        closedMessage: "the browser closed the connection of the GenesisTools extension",
    });
    const listeners = new Set<(answer: XPageAnswer) => void>();
    /** What came before anybody listened. */
    const early: XPageAnswer[] = [];
    client.onNotification(({ method, params }) => {
        const message = { event: method, ...Object(params) };

        if (!isXTabMessage(message) || !("event" in message)) {
            return;
        }

        const { event: _event, tab: _tab, ...answer } = message;

        if (listeners.size === 0) {
            early.push(answer);
        }

        for (const listener of listeners) {
            listener(answer);
        }
    });

    try {
        await client.call("open", { post }, { signal, timeoutMs: OPEN_MS });
    } catch (error) {
        client.close();
        throw error;
    }

    return {
        onAnswer(listener) {
            listeners.add(listener);
            early.splice(0).forEach(listener);
            return () => listeners.delete(listener);
        },
        scroll: async () => {
            await client.call("scroll");
        },
        signedIn: async () => (await client.call("signedIn")) === true,
        close: async () => {
            try {
                await client.call("close");
            } catch (error) {
                log.debug({ error, post }, "our tab was already gone");
            } finally {
                client.close();
            }
        },
    };
}
