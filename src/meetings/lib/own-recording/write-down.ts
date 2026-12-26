import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { splitLines } from "@genesiscz/utils/fs/read-lines";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import type { LanguageShares } from "./language";

const { log } = logger.scoped("meetings-own-words");

/** What somebody said in a clip, in the seconds of that clip. */
export const saidSchema = z.object({ text: z.string(), fromSec: z.number(), toSec: z.number() });
export type Said = z.infer<typeof saidSchema>;

/** Writes down what is said in a sound. One of them holds a loaded model, so it is opened once and closed. */
export interface SpeechWriter {
    /** One channel of `SPEECH_RATE`. `auto`: the provider finds the language of this clip by itself. */
    write(samples: Float32Array, language: string): Promise<Said[]>;
    /**
     * Which languages the speech model hears in a clip, with their shares. None when this Mac has no model that can tell.
     * Ask for all clips before the first `write`: the model is loaded for the one and then again for the other.
     */
    languages(samples: Float32Array): Promise<LanguageShares>;
    close(): void;
}

export interface SpeechWriterOptions {
    provider: string;
    model: string;
    signal?: AbortSignal;
}
export type OpenSpeechWriter = (options: SpeechWriterOptions) => SpeechWriter;

export const languageSharesSchema = z.record(z.string(), z.number());
export const writeAnswerSchema = z.union([
    z.object({ said: z.array(saidSchema) }),
    z.object({ languages: languageSharesSchema }),
    z.object({
        error: z.string(),
        /** The model or the provider is behind a network that does not answer. */
        offline: z.boolean().optional(),
    }),
]);

/** The words need the internet and this Mac has none: the model is not here yet, or a provider on a server writes them. */
export class SpeechOfflineError extends Error {
    constructor({ provider, model }: Pick<SpeechWriterOptions, "provider" | "model">, cause: string) {
        const what =
            provider === LOCAL_PROVIDER
                ? `The speech model ${model} is not on this Mac, and it could not be downloaded`
                : `The speech provider ${provider} could not be reached`;
        super(`${what} (${cause.replace(/[.?!]+$/, "")}). Connect this Mac to the internet.`);
        this.name = "SpeechOfflineError";
    }
}

/** Stands for the language in a line that asks for the languages. */
export const ASKS_LANGUAGES = "?";

/**
 * `tools transcribe --local`: its default there is the best local model for a language other than English
 * (`STATIC_TASK_MODELS`). A provider that costs money runs only when somebody names it.
 */
export const LOCAL_PROVIDER = "local-hf";

/** A clip of half a minute takes about 7 s on a busy Mac, and the first one may download the model. */
const FIRST_CLIP_MS = 30 * 60_000;
const CLIP_MS = 5 * 60_000;

/**
 * The model in a child process: its native runtime takes the memory of the model and can crash, and the Meetings
 * service must survive both. A stop kills it at once.
 */
export const openModelWriter = (
    { provider, model, signal }: SpeechWriterOptions,
    /** Tests pass a stalled worker and a short limit. */
    stub: { command?: string[]; firstClipMs?: number } = {}
): SpeechWriter => {
    signal?.throwIfAborted();
    const worker = join(moduleDir(import.meta), "write-down-worker.ts");
    const child = Bun.spawn(stub.command ?? [process.execPath, "--no-install", worker, provider, model], {
        env: env.getProcessEnv(),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        ...(signal ? { signal } : {}),
    });
    const answers = splitLines(child.stdout);
    // Read all the time, so a library that prints much never fills the pipe and stops the model.
    const problems = new Response(child.stderr).text();
    let limitMs = stub.firstClipMs ?? FIRST_CLIP_MS;

    const ask = async (what: string, samples: Float32Array) => {
        // Before the write: the worker reads only after its model loaded, so a long clip waits in the flush.
        const timer = setTimeout(() => child.kill("SIGKILL"), limitMs);

        try {
            child.stdin.write(
                `${what} ${Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString("base64")}\n`
            );
            await child.stdin.flush();
        } catch (error) {
            // A model that cannot start is gone before it reads the clip. Its last answer below says why.
            log.debug({ error }, "the speech model took no sound");
        }

        try {
            for (;;) {
                const line = await answers.next();
                signal?.throwIfAborted();

                if (line.done) {
                    throw new Error(
                        `The speech model stopped (exit ${await child.exited}): ${(await problems).slice(-500)}`
                    );
                }

                const answer = writeAnswerSchema.safeParse(jsonOf(line.value));

                if (!answer.success) {
                    log.debug(
                        { line: line.value.slice(0, 200) },
                        "the speech model printed something that is no answer"
                    );
                    continue;
                }

                if ("error" in answer.data) {
                    throw answer.data.offline
                        ? new SpeechOfflineError({ provider, model }, answer.data.error)
                        : new Error(answer.data.error);
                }

                limitMs = CLIP_MS;
                return answer.data;
            }
        } finally {
            clearTimeout(timer);
        }
    };

    return {
        async write(samples, language) {
            const answer = await ask(language, samples);
            return "said" in answer ? answer.said : [];
        },
        async languages(samples) {
            const answer = await ask(ASKS_LANGUAGES, samples);
            return "languages" in answer ? answer.languages : {};
        },
        close: () => child.kill("SIGKILL"),
    };
};

function jsonOf(line: string): unknown {
    try {
        return SafeJSON.parse(line, { strict: true });
    } catch {
        // lint-ok: the caller logs a line that is no answer
        return undefined;
    }
}
