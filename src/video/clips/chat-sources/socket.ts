import { logger } from "@genesiscz/utils/logger";
import type { ChatSocket } from "./live";

const OPEN_MS = 15_000;
/** A chat server pings well within this; a quiet connection that long is dead. */
const SILENT_MS = 360_000;

/**
 * A WebSocket as the live drivers need it: resolves once the chat is joined (`joined` is called), names its end, and
 * notices a connection gone quiet. A server that accepts the socket and refuses the chat is a failure, not a silence.
 */
export async function openSocket({
    url,
    onOpen,
    onText,
}: {
    url: string;
    onOpen?: (send: (text: string) => void) => void;
    onText: (text: string, send: (text: string) => void, joined: () => void) => void;
}): Promise<ChatSocket> {
    const socket = new WebSocket(url);
    let silence: ReturnType<typeof setTimeout> | undefined;
    const send = (text: string) => socket.send(text);
    let heardAt = Date.now();
    const alive = () => {
        heardAt = Date.now();
        clearTimeout(silence);
        silence = setTimeout(() => socket.close(), SILENT_MS);
        silence.unref?.();
    };
    const closed = new Promise<void>((resolve) => {
        socket.addEventListener("close", () => {
            clearTimeout(silence);
            resolve();
        });
    });

    await new Promise<void>((resolve, reject) => {
        const host = new URL(url).host;
        const timer = setTimeout(() => {
            socket.close();
            reject(new Error(`No chat from ${host} in ${OPEN_MS / 1000} s`));
        }, OPEN_MS);
        const joined = () => {
            clearTimeout(timer);
            resolve();
        };
        socket.addEventListener("open", () => {
            alive();
            onOpen?.(send);
        });
        socket.addEventListener("message", ({ data }) => {
            alive();
            onText(String(data), send, joined);
        });
        socket.addEventListener("close", ({ code, reason }) => {
            clearTimeout(timer);
            reject(new Error(`${host} closed the chat: ${code} ${reason}`));
        });
        socket.addEventListener("error", (event) => {
            clearTimeout(timer);
            logger.debug({ url, event: String(event) }, "[video] chat socket error");
            reject(new Error(`The connection to ${host} failed`));
        });
    });
    return { closed, close: () => socket.close(), heardAt: () => heardAt };
}
