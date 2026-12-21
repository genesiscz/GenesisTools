import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { isObject } from "@genesiscz/utils/object";
import { hubServerSocketPath } from "./paths";
import { type CallResult, type EndReason, LineBuffer } from "./protocol";

/** A reply past this is dropped and the caller does the work itself, instead of buffering until the timeout. */
const MAX_REPLY_CHARS = 64 * 1024 * 1024;

/**
 * One call to the resident hub server, if one runs: the same argv the CLI takes, answered by the server's door
 * with its warm caches. Null when no server listens, it has no door for this argv (`unsupported`), it is
 * draining, or it does not answer in time — the caller then does the work itself, exactly as before. Never
 * starts a server.
 */
export async function callHubServer({
    argv,
    timeoutMs,
    socketPath = hubServerSocketPath(),
    maxReplyChars = MAX_REPLY_CHARS,
    rootsKey,
}: {
    argv: string[];
    timeoutMs: number;
    socketPath?: string;
    maxReplyChars?: number;
    /** The caller's `nativeRootsKey()`: a server that resolves other provider roots answers null instead. */
    rootsKey?: string;
}): Promise<CallResult | null> {
    if (!existsSync(socketPath)) {
        return null;
    }

    return new Promise((resolve) => {
        let settled = false;
        const replyLines = new LineBuffer(maxReplyChars);
        const socket = createConnection(socketPath);
        const finish = (result: CallResult | null, why?: string) => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(timer);
            socket.destroy();
            if (why) {
                logger.debug(
                    { argv: argv.slice(0, 3), why },
                    "[hub-server client] no answer; the caller does the work"
                );
            }

            resolve(result);
        };
        const timer = setTimeout(() => finish(null, `no answer in ${timeoutMs} ms`), timeoutMs);
        socket.once("connect", () => {
            socket.write(`${SafeJSON.stringify({ id: 1, op: "call", argv, timeoutMs, rootsKey }, { strict: true })}\n`);
        });
        // Decode across chunks: a multi-byte character split between two chunks must not become U+FFFD.
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => {
            const lines = replyLines.push(String(chunk));
            if (lines === null) {
                finish(null, `reply longer than ${maxReplyChars} characters`);
                return;
            }

            const line = lines[0];
            if (line === undefined) {
                return;
            }

            try {
                const reply = SafeJSON.parse(line, { strict: true }) as {
                    ok?: boolean;
                    code?: string;
                    stdout?: string;
                    stderr?: string;
                    exit?: number;
                };
                if (reply.ok === true && typeof reply.stdout === "string" && typeof reply.exit === "number") {
                    finish({ stdout: reply.stdout, stderr: reply.stderr ?? "", exit: reply.exit });
                    return;
                }

                finish(null, `server answered ${reply.code ?? "not ok"}`);
            } catch (error) {
                finish(null, `unreadable reply: ${String(error)}`);
            }
        });
        socket.once("error", (error) => finish(null, `socket error: ${error.message}`));
        socket.once("close", () => finish(null, "closed before an answer"));
    });
}

export type HubServerProbe = { state: "answers"; reply: Record<string, unknown> } | { state: "busy" | "absent" };

/**
 * One `health` or `drain` request on a fresh connection. `absent` when nothing listens (no socket file, or the
 * connection is refused: the server is gone), `busy` when the connection opens but no reply comes in time (a
 * server is there, working). Never starts a server.
 */
export async function askHubServer(
    op: "health" | "drain",
    { timeoutMs, socketPath = hubServerSocketPath() }: { timeoutMs: number; socketPath?: string }
): Promise<HubServerProbe> {
    if (!existsSync(socketPath)) {
        return { state: "absent" };
    }

    return new Promise((resolve) => {
        let connected = false;
        const socket = createConnection(socketPath);
        const lines = new LineBuffer();
        const finish = (probe: HubServerProbe) => {
            clearTimeout(timer);
            socket.destroy();
            resolve(probe);
        };
        const timer = setTimeout(() => finish({ state: connected ? "busy" : "absent" }), timeoutMs);
        socket.setEncoding("utf8");
        socket.once("connect", () => {
            connected = true;
            socket.write(`${SafeJSON.stringify({ id: 1, op }, { strict: true })}\n`);
        });
        socket.on("data", (chunk: string) => {
            const line = lines.push(chunk)?.[0];

            if (line === undefined) {
                return;
            }

            try {
                const reply: unknown = SafeJSON.parse(line, { strict: true });
                finish(isObject(reply) ? { state: "answers", reply } : { state: "busy" });
            } catch (err) {
                logger.debug({ err }, "[hub-server client] unreadable probe reply");
                finish({ state: "busy" });
            }
        });
        socket.once("error", (err) => {
            logger.debug({ err, socketPath }, "[hub-server client] probe connection failed");
            finish({ state: connected ? "busy" : "absent" });
        });
    });
}

/**
 * How a followed stream door ended; `closed` is a connection that dropped before the server said why, and
 * `other-roots` a running server that reads other provider roots and never started the stream: asking again changes
 * nothing, so the caller runs it itself.
 */
export interface HubServerEnd {
    exit: number;
    stderr: string;
    reason: EndReason | "closed" | "other-roots";
}

/** How long a server may take to accept a subscription; the stream itself has no deadline. */
const SUBSCRIBE_START_MS = 5_000;

/**
 * Follow one stream door of the resident hub server (`op: "subscribe"`, the op the app's ToolsServerClient uses):
 * each line the door writes reaches `onLine`. Null when no server listens, it refuses before the stream starts (no
 * door for this argv, draining), or it does not accept within `startTimeoutMs`: the caller then runs the stream
 * itself, as it does for the `other-roots` end. An aborted `signal` sends `cancel`. Never starts a server.
 */
export async function subscribeHubServer({
    argv,
    onLine,
    signal,
    rootsKey,
    startTimeoutMs = SUBSCRIBE_START_MS,
    socketPath = hubServerSocketPath(),
}: {
    argv: string[];
    onLine: (line: string) => void;
    signal: AbortSignal;
    /** The caller's `nativeRootsKey()`: a server that resolves other provider roots ends with `other-roots`. */
    rootsKey?: string;
    startTimeoutMs?: number;
    socketPath?: string;
}): Promise<HubServerEnd | null> {
    if (!existsSync(socketPath) || signal.aborted) {
        return null;
    }

    return new Promise((resolve) => {
        let settled = false;
        let started = false;
        const lines = new LineBuffer(MAX_REPLY_CHARS);
        const socket = createConnection(socketPath);
        const finish = (end: HubServerEnd | null, why?: string) => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(startDeadline);
            signal.removeEventListener("abort", cancel);
            socket.destroy();
            if (why) {
                logger.debug({ argv: argv.slice(0, 3), why }, "[hub-server client] stream ended");
            }

            resolve(end);
        };
        const cancel = () => {
            if (socket.writable) {
                socket.write(`${SafeJSON.stringify({ id: 1, op: "cancel" }, { strict: true })}\n`);
            }

            finish({ exit: 0, stderr: "", reason: "cancelled" });
        };
        const begin = () => {
            started = true;
            clearTimeout(startDeadline);
        };
        // A server that took the socket but never answers would hold the caller forever: it runs the stream itself.
        const startDeadline = setTimeout(
            () => finish(null, "the subscription was not accepted in time"),
            startTimeoutMs
        );
        signal.addEventListener("abort", cancel, { once: true });
        socket.setEncoding("utf8");
        socket.once("connect", () => {
            socket.write(`${SafeJSON.stringify({ id: 1, op: "subscribe", argv, rootsKey }, { strict: true })}\n`);
        });
        socket.on("data", (chunk: string) => {
            const complete = lines.push(chunk);
            if (complete === null) {
                finish(started ? { exit: 1, stderr: "", reason: "closed" } : null, "reply line too long");
                return;
            }

            for (const line of complete) {
                let message: unknown;
                try {
                    message = SafeJSON.parse(line, { strict: true });
                } catch (err) {
                    logger.debug({ err }, "[hub-server client] unreadable stream message");
                    continue;
                }

                if (!isObject(message)) {
                    continue;
                }

                if (message.accepted === true) {
                    begin();
                    continue;
                }

                if (Array.isArray(message.lines)) {
                    begin();
                    for (const written of message.lines) {
                        if (typeof written === "string") {
                            onLine(written);
                        }
                    }

                    continue;
                }

                if (message.end === true) {
                    finish({
                        exit: typeof message.exit === "number" ? message.exit : 1,
                        stderr: typeof message.stderr === "string" ? message.stderr : "",
                        reason: isEndReason(message.reason) ? message.reason : "error",
                    });
                    return;
                }

                if (message.ok === false) {
                    if (!started && message.code === "other-roots") {
                        finish({ exit: 1, stderr: "", reason: "other-roots" }, "server reads other provider roots");
                        return;
                    }

                    finish(
                        started ? { exit: 1, stderr: "", reason: "error" } : null,
                        `server answered ${String(message.code)}`
                    );
                    return;
                }
            }
        });
        socket.once("error", (err) => finish(started ? { exit: 1, stderr: "", reason: "closed" } : null, err.message));
        socket.once("close", () => finish(started ? { exit: 1, stderr: "", reason: "closed" } : null, "closed"));
    });
}

function isEndReason(value: unknown): value is EndReason {
    return value === "done" || value === "cancelled" || value === "restart" || value === "error";
}
