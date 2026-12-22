import { spawn } from "node:child_process";
import { AsyncQueue } from "@genesiscz/utils/agent-harness/async-queue";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { killProcessGroup } from "@genesiscz/utils/process/killWithEscalation";
import { z } from "zod";
import type { LiveSttSession, LiveTranscriptEvent } from "../types";

const { log } = logger.scoped("ai-stt");

const line = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("ready") }),
    z.object({ kind: z.literal("start") }),
    z.object({
        kind: z.enum(["partial", "pause", "final"]),
        text: z.string(),
        others: z.array(z.string()).optional(),
        confidence: z.number().optional(),
        language: z.string(),
    }),
    z.object({ kind: z.literal("error"), error: z.string() }),
]);

/** Speech recognition on this Mac. It has no account, so it is no provider of `openLiveStt`. */
export interface AppleStt extends Pick<LiveSttSession, "write" | "end" | "events" | "close"> {
    /** Resolves when the models are loaded. Sound written before is kept, and nothing of it is lost. */
    ready: Promise<void>;
}

/** `command` starts the recognizer: `ax-tool live-speech --languages en-US,cs-CZ --rate 16000`. */
export function openAppleStt({ command, signal }: { command: string[]; signal?: AbortSignal }): AppleStt {
    signal?.throwIfAborted();
    const child = spawn(command[0], command.slice(1), { stdio: ["pipe", "pipe", "pipe"], detached: true });
    const queue = new AsyncQueue<LiveTranscriptEvent>();
    const { promise: ready, resolve, reject } = Promise.withResolvers<void>();
    const opened = performance.now();
    let startedAtMs = 0;
    let ended = false;
    void ready.catch(() => {});

    function finish(error?: string) {
        if (ended) {
            return;
        }
        ended = true;
        reject(new Error(error ?? "The speech recognizer ended"));
        if (error) {
            queue.push({ kind: "error", text: "", isFinal: false, startedAtMs, error });
        }
        queue.close();
    }

    function hear(text: string) {
        const event = line.parse(SafeJSON.parse(text, { strict: true }));
        if (event.kind === "ready") {
            resolve();
        } else if (event.kind === "error") {
            finish(event.error);
        } else if (event.kind === "start") {
            startedAtMs = performance.now() - opened;
            queue.push({ kind: "speech_start", text: "", isFinal: false, startedAtMs });
        } else {
            const isFinal = event.kind === "final";
            queue.push({
                // A pause is a quick guess at the whole sentence, which its final words may put right.
                kind: event.kind === "pause" ? "speech_end" : event.kind,
                text: event.text,
                ...(event.others ? { others: event.others } : {}),
                isFinal,
                confidence: event.confidence,
                startedAtMs,
                ...(isFinal ? { endedAtMs: performance.now() - opened } : {}),
            });
        }
    }

    async function read() {
        let buffer = "";
        child.stdout.setEncoding("utf8");
        for await (const chunk of child.stdout) {
            buffer += chunk;
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const text of lines) {
                if (text.trim() && !ended) {
                    hear(text);
                }
            }
        }
        finish();
    }

    const stop = () => {
        finish();
        killProcessGroup(child, "SIGTERM", "speech recognizer");
    };
    child.once("error", (error) => finish(error.message));
    child.stdin.on("error", (error) => log.debug({ error }, "speech recognizer took no more sound"));
    child.stderr.on("data", (chunk) => log.debug({ stderr: String(chunk).slice(0, 2000) }, "speech recognizer"));
    signal?.addEventListener("abort", stop, { once: true });
    child.once("exit", (code, exitSignal) => {
        signal?.removeEventListener("abort", stop);
        log.debug({ code, signal: exitSignal }, "speech recognizer ended");
    });
    read().catch((error: unknown) => finish(error instanceof Error ? error.message : "The speech recognizer failed"));

    return {
        ready,
        write(pcm) {
            if (!ended && child.stdin.writable) {
                child.stdin.write(pcm);
            }
        },
        end: () => void child.stdin.end(),
        async *events() {
            for (let event = await queue.take(); event; event = await queue.take()) {
                yield event;
            }
        },
        close: async () => stop(),
    };
}
