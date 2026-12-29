import { abortableSleep } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import { stopSignal } from "@genesiscz/utils/process/child-scope";
import type { ChatMessage, ChatRecording, ChatSource, ChatSourceId, ClipProviderId } from "../types";
import { perRecording } from "./per-recording";

const RETRY_MS = [1000, 2000, 5000, 10_000, 30_000];
/** Seconds at both ends of a connection that the replay is asked for too; a message seen twice is kept once. */
const EDGE_SEC = 5;
/** Messages reach a socket within a few seconds; a stretch waits this long after its end. */
const LATE_MS = 4000;
const LOOK_LIVE_MS = 60_000;

/** A socket of a running stream's chat. */
export interface ChatSocket {
    /** Resolves when the connection ends, for any reason. */
    closed: Promise<void>;
    close(): void;
    /** When the server last sent something: a connection that died quietly saw nothing after that. */
    heardAt(): number;
}

export type ConnectChat = (input: {
    recording: ChatRecording;
    /** Second 0 of the recording, for the offsets. */
    originMs: number;
    onMessage: (message: ChatMessage) => void;
    signal?: AbortSignal;
}) => Promise<ChatSocket>;

interface Session {
    messages: Map<string, ChatMessage>;
    /** Stretches of the recording, in seconds, during which the socket was open. */
    covered: Array<{ from: number; end: () => number }>;
    socket: ChatSocket | null;
    ended: boolean;
}

/** The parts of `from`..`to` that no open socket saw. */
export function uncovered(
    covered: ReadonlyArray<{ from: number; to: number | null }>,
    from: number,
    to: number
): Array<{ from: number; to: number }> {
    const gaps: Array<{ from: number; to: number }> = [];
    let at = from;

    for (const stretch of [...covered].sort((a, b) => a.from - b.from)) {
        const end = stretch.to ?? Number.POSITIVE_INFINITY;

        // A stretch that ends before it starts (a socket that heard nothing yet) covers nothing.
        if (end <= stretch.from || end <= at || stretch.from >= to) {
            continue;
        }

        if (stretch.from > at) {
            gaps.push({ from: at, to: stretch.from });
        }

        at = Math.min(to, end);
    }

    if (at < to) {
        gaps.push({ from: at, to });
    }

    return gaps;
}

/**
 * The chat of a running stream: a socket writes it down while the stream runs, and every stretch the socket did not see
 * (before it joined, while it was lost) is read from the site's replay, which also answers for a running stream.
 */
export function liveChatSource({
    id,
    title,
    provider,
    connect,
    fill,
    originOf,
    isLive,
    lookLiveMs = LOOK_LIVE_MS,
}: {
    id: ChatSourceId;
    title: string;
    provider: ClipProviderId;
    connect: ConnectChat;
    fill: ChatSource;
    originOf: (recording: ChatRecording, signal?: AbortSignal) => Promise<number>;
    isLive: (recording: ChatRecording, signal?: AbortSignal) => Promise<boolean>;
    /** How often it is asked whether the stream still runs. */
    lookLiveMs?: number;
}): ChatSource {
    const start = perRecording(async (recording, signal) => {
        const originMs = await originOf(recording, signal);
        const stop = stopSignal(signal);
        const session: Session = { messages: new Map(), covered: [], socket: null, ended: false };
        const run = async () => {
            let attempt = 0;

            while (!session.ended && !stop?.aborted) {
                try {
                    const socket = await connect({
                        recording,
                        originMs,
                        signal: stop,
                        onMessage: (message) => session.messages.set(message.id, message),
                    });

                    // A stop or the end of the stream can come while the connection is made.
                    if (stop?.aborted || session.ended) {
                        socket.close();
                        break;
                    }

                    // An open socket saw nothing after the last thing it heard: it can be dead without saying so.
                    const heardSec = () => (socket.heardAt() - originMs) / 1000 - EDGE_SEC;
                    const open = { from: (Date.now() - originMs) / 1000 + EDGE_SEC, end: heardSec };
                    session.covered.push(open);
                    session.socket = socket;
                    attempt = 0;
                    stop?.addEventListener("abort", socket.close, { once: true });
                    await socket.closed;
                    stop?.removeEventListener("abort", socket.close);
                    session.socket = null;
                    const lastSec = heardSec();
                    open.end = () => lastSec;
                    logger.info({ vod: recording.vod.id }, "[video] the live chat connection ended; joining again");
                } catch (error) {
                    stop?.throwIfAborted();
                    logger.warn({ error, vod: recording.vod.id }, "[video] the live chat cannot be joined");
                }

                if (!session.ended) {
                    await abortableSleep(RETRY_MS[Math.min(attempt++, RETRY_MS.length - 1)], stop);
                }
            }
        };
        const watch = async () => {
            while (!stop?.aborted) {
                await abortableSleep(lookLiveMs, stop);
                const live = await isLive(recording, signal).catch((error) => {
                    logger.warn({ error }, "[video] could not ask whether the stream runs");
                    return true;
                });

                if (!live) {
                    session.ended = true;
                    session.socket?.close();
                    return;
                }
            }
        };

        for (const task of [run(), watch()]) {
            task.catch((error) => logger.debug({ error }, "[video] live chat task ended"));
        }

        return { session, originMs };
    });

    return {
        id,
        title,
        kind: "live",
        // What it missed comes from the replay.
        version: fill.version,
        speed: 10,
        stretchSec: 30,
        jobs: 1,
        async can({ vod }) {
            if (vod.provider !== provider) {
                return { ok: false, why: `It is not a ${provider} recording` };
            }

            return vod.live
                ? { ok: true, why: "The stream runs, so its chat is written down while it runs" }
                : { ok: false, why: "The stream has ended" };
        },
        async read({ recording, fromSec, toSec, signal }) {
            const { session, originMs } = await start(recording, signal);
            const stop = stopSignal(signal);

            while (!session.ended && Date.now() < originMs + (toSec + EDGE_SEC) * 1000 + LATE_MS) {
                await abortableSleep(1000, stop);
            }

            const result = new Map<string, ChatMessage>();

            const covered = session.covered.map(({ from, end }) => ({ from, to: end() }));

            for (const gap of uncovered(covered, fromSec, toSec)) {
                for (const message of await fill.read({ recording, fromSec: gap.from, toSec: gap.to, signal })) {
                    result.set(message.id, message);
                }
            }

            for (const message of session.messages.values()) {
                if (message.offsetSec >= fromSec && message.offsetSec < toSec) {
                    result.set(message.id, message);
                }
            }

            return [...result.values()].sort((a, b) => a.offsetSec - b.offsetSec);
        },
    };
}
