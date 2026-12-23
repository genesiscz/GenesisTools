import { spawn } from "node:child_process";
import { AsyncQueue } from "@genesiscz/utils/agent-harness/async-queue";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { killProcessGroup } from "@genesiscz/utils/process/killWithEscalation";
import { z } from "zod";
import type { LiveSttSession, LiveTranscriptEvent } from "../types";

const { log } = logger.scoped("ai-stt");

/** The models can take long to load the first time, but not for ever. */
const READY_DEADLINE_MS = 60_000;
/** A recognizer that closed its output has this long to say how it ended. */
const EXIT_DEADLINE_MS = 1_000;
/** After the end of the sound, the longest silence of the recognizer before it is given up on. */
const END_DEADLINE_MS = 30_000;
/** And in any case this long after the end of the sound. Speech is heard many times faster than it was said. */
const FINISH_DEADLINE_MS = 10 * 60_000;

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
export function openAppleStt({
    command,
    signal,
    readyTimeoutMs = READY_DEADLINE_MS,
    endTimeoutMs = END_DEADLINE_MS,
    finishTimeoutMs = FINISH_DEADLINE_MS,
}: {
    command: string[];
    signal?: AbortSignal;
    readyTimeoutMs?: number;
    endTimeoutMs?: number;
    finishTimeoutMs?: number;
}): AppleStt {
    signal?.throwIfAborted();
    const child = spawn(command[0], command.slice(1), { stdio: ["pipe", "pipe", "pipe"], detached: true });
    const queue = new AsyncQueue<LiveTranscriptEvent>();
    const { promise: ready, resolve, reject } = Promise.withResolvers<void>();
    const opened = performance.now();
    let startedAtMs = 0;
    let ended = false;
    let isReady = false;
    let isInputEnded = false;
    let stall: ReturnType<typeof setTimeout> | undefined;
    let limit: ReturnType<typeof setTimeout> | undefined;
    void ready.catch(() => {});

    function giveUp(afterMs: number) {
        finish(`The speech recognizer did not finish within ${afterMs / 1000} s after the sound ended`);
        killProcessGroup(child, "SIGTERM", "speech recognizer");
    }

    /** Each line starts it again, so a long file that is still being heard is not cut. */
    function watchTheEnd() {
        if (!isInputEnded || !isReady || ended) {
            return;
        }
        clearTimeout(stall);
        stall = setTimeout(giveUp, endTimeoutMs, endTimeoutMs);
    }

    function finish(error?: string) {
        if (ended) {
            return;
        }
        ended = true;
        clearTimeout(deadline);
        clearTimeout(stall);
        clearTimeout(limit);
        reject(new Error(error ?? "The speech recognizer ended"));
        if (error) {
            queue.push({ kind: "error", text: "", isFinal: false, startedAtMs, error });
        }
        queue.close();
    }

    function hear(text: string) {
        const event = line.parse(SafeJSON.parse(text, { strict: true }));
        if (event.kind === "ready") {
            clearTimeout(deadline);
            isReady = true;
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
                    watchTheEnd();
                }
            }
        }
        finish(await howItEnded());
    }

    /** Nothing for a normal end, else what went wrong: a killed recognizer must not look like a finished one. */
    async function howItEnded(): Promise<string | undefined> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<string>((done) => {
            timer = setTimeout(done, EXIT_DEADLINE_MS, "The speech recognizer closed its output and did not end");
        });
        const failure = await Promise.race([exited, late]);
        clearTimeout(timer);
        return failure;
    }

    const stop = () => {
        finish();
        killProcessGroup(child, "SIGTERM", "speech recognizer");
    };
    const deadline = setTimeout(() => {
        finish(`The speech recognizer was not ready after ${readyTimeoutMs / 1000} s`);
        killProcessGroup(child, "SIGTERM", "speech recognizer");
    }, readyTimeoutMs);
    child.once("error", (error) => finish(error.message));
    const exited = new Promise<string | undefined>((done) => {
        child.once("error", (error) => done(error.message));
        child.once("exit", (code, exitSignal) =>
            done(code === 0 ? undefined : `The speech recognizer ended with ${exitSignal ?? `code ${code}`}`)
        );
    });
    child.stdin.on("error", (error) => log.debug({ error }, "speech recognizer took no more sound"));
    child.stderr.on("data", (chunk) => log.debug({ stderr: String(chunk).slice(0, 2000) }, "speech recognizer"));
    signal?.addEventListener("abort", stop, { once: true });
    child.once("exit", (code, exitSignal) => {
        signal?.removeEventListener("abort", stop);
        log.debug({ code, signal: exitSignal }, "speech recognizer ended");
    });
    read()
        .catch((error: unknown) => finish(error instanceof Error ? error.message : "The speech recognizer failed"))
        .finally(() => {
            // A recognizer that was given up on must not keep running.
            if (child.exitCode === null && child.signalCode === null) {
                killProcessGroup(child, "SIGTERM", "speech recognizer");
            }
        });

    return {
        ready,
        write(pcm) {
            if (!ended && child.stdin.writable) {
                child.stdin.write(pcm);
            }
        },
        end: () => {
            child.stdin.end();
            if (!isInputEnded && !ended) {
                limit = setTimeout(giveUp, finishTimeoutMs, finishTimeoutMs);
            }
            isInputEnded = true;
            watchTheEnd();
        },
        async *events() {
            for (let event = await queue.take(); event; event = await queue.take()) {
                yield event;
            }
        },
        close: async () => stop(),
    };
}
