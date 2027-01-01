import { logger } from "@genesiscz/utils/logger";
import { embed as sdkEmbed, embedMany as sdkEmbedMany, generateImage as sdkGenerateImage } from "ai";
import type { MediaAsk } from "../catalog/media/types";
import { openRouterExtras } from "../catalog/openrouter";
import type { TaskName } from "../config/schema";
import { type CallLLMOptions, type CallLLMResult, callLLM } from "../core/call";
import type { ModelRef } from "../core/model-ref";
import { resolveModel, TASK_CAPABILITY } from "../core/resolve";
import type { ResolvedBinding } from "../core/types";
import { type MakeOptions, makeMedia, wishFor } from "../media/make";
import type { MediaOrder } from "../media/order";
import type {
    EmbeddingResult,
    EmbedOptions,
    SummarizationResult,
    SummarizeOptions,
    TranscribeOptions,
    TranscriptionResult,
    TranslateOptions,
    TranslationResult,
    TTSResult,
} from "../types";
import { recordUsage } from "../usage";
import { resolveForTask } from "./resolve-task";
import type { SpeakOptions } from "./Synthesizer";
import { Synthesizer } from "./Synthesizer";
import { Transcriber } from "./Transcriber";
import { taskModelRef } from "./task-models";

/**
 * One entry point per task verb.
 *
 * Before this there were four ways to speak (`AI.speak`, `Synthesizer`,
 * `say/lib/speak.ts` forcing `provider:"local"`, and youtube reaching for
 * `getTextToSpeechProvider` directly) and each had picked up its own idea of how
 * a provider gets chosen. `ai.*` is the only entry point new code should use:
 * every verb resolves through the same ladder, binds a provider plugin, and
 * disposes it.
 *
 * `dispose()` is not optional politeness — a local binding holds a loaded model
 * per bind (local/adapters/index.ts:102-139), so every method here runs its work
 * inside `withBinding`, which frees it in a `finally` even on throw.
 */

export interface ImageOptions {
    /** How many images to generate. Provider-capped; HuggingFace serves one per call. */
    n?: number;
    /** `<width>x<height>`, the ai-sdk spelling. */
    size?: `${number}x${number}`;
}

export interface ImageResult {
    images: Uint8Array[];
    model: string;
    provider: string;
}

export interface VideoOptions extends Omit<MakeOptions, "made" | "app">, Omit<MediaAsk, "kind" | "prompt"> {
    provider: string;
    model: string;
    /** Id or name of the account that pays. */
    account: string;
    /** What it is for, such as "clips/studio/<video>/<scene>/motion". */
    scope?: string;
    /** Another version of the same ask. Absent: one that is there is taken. */
    take?: number;
    app?: string;
}

export interface TaskCommonOptions {
    /** `opus`, `deepgram/nova-3`, `@account/acc_x:whisper-1` — or nothing, to use the config default. */
    model?: ModelRef;
    /** Tool name, for `defaults.app.<app>.<task>` overrides. */
    app?: string;
}

/**
 * The text verbs also take a CLI-shaped `--provider` for one call.
 *
 * A lone provider has no ref spelling (core/model-ref.ts), so `taskModelRef`
 * fills the model half with that provider's default for the task. The choice is
 * never written to the config: a flag is a per-call choice, and the saved
 * default changes only through `tools ai config`.
 */
export interface TextTaskOptions extends TaskCommonOptions {
    provider?: string;
}

export class NotImplementedError extends Error {
    constructor(what: string, where: string) {
        super(`${what} is not implemented yet — ${where}`);
        this.name = "NotImplementedError";
    }
}

/**
 * Book an image generation in the shared usage log.
 *
 * Image spend was invisible: this verb recorded nothing, and the SDK drops
 * OpenRouter's reported `cost` from mapped image usage, so a run of image calls
 * left no trace in `tools ai usage` at all.
 *
 * Images are not token-priced, so the row carries 0/0 tokens and its cost comes
 * from the per-image fee instead. When no fee is known the event is still
 * recorded, WITHOUT `costUsd` — absent means unknown, never zero, which is what
 * keeps `unpricedEvents` able to say how much of a total is missing.
 *
 * Fired, not awaited: `recordUsage` never throws, and an accounting row must not
 * sit between the provider's answer and the caller's return.
 */
function recordImageUsage(resolved: ResolvedBinding, images: number, app?: string): void {
    const perImage =
        resolved.plugin.id === "openrouter" ? openRouterExtras(resolved.model.id)?.imageOutputPerImage : undefined;

    void recordUsage({
        app: app ?? "ai-image",
        accountId: resolved.account.id,
        provider: resolved.account.provider,
        modelId: resolved.model.id,
        inputTokens: 0,
        outputTokens: 0,
        ...(perImage === undefined ? {} : { costUsd: perImage * images }),
        meta: { kind: "image", images },
    });
}

async function withBinding<T>(
    opts: Parameters<typeof resolveForTask>[0],
    use: (resolved: ResolvedBinding) => Promise<T>
): Promise<T> {
    const resolved = await resolveForTask(opts);

    try {
        return await use(resolved);
    } finally {
        resolved.binding.dispose?.();
    }
}

/**
 * The text verbs, with the binding owned here rather than inside `callLLM`.
 *
 * `callLLM` resolves a ref into a binding and then only ever asks it for
 * `language()`; nothing frees it afterwards, so every summarize and translate
 * left a binding behind. Resolving one rung earlier and handing `callLLM` the
 * already-resolved binding (which its `model` parameter accepts) changes no
 * resolution behaviour — it is the same `resolveModel(ref, { task, app })` call
 * — while putting the `dispose()` in a `finally` this file controls.
 *
 * It also makes "no model named" work: `callLLM` refuses a call with no ref at
 * all, whereas `resolveModel(undefined, …)` walks the config ladder, which is
 * what the old single-string summarize did before the facade, and what
 * `tools ai summarize` still asks for when no flag names a provider or model.
 */
async function withLanguageBinding<T>(
    opts: { task: TaskName; model?: ModelRef; provider?: string; app?: string },
    use: (resolved: ResolvedBinding) => Promise<T>
): Promise<T> {
    const ref = opts.provider
        ? taskModelRef({ provider: opts.provider, model: opts.model }, TASK_CAPABILITY[opts.task])
        : opts.model;
    const resolved = await resolveModel(ref, {
        task: opts.task,
        ...(opts.app ? { app: opts.app } : {}),
    });

    try {
        return await use(resolved);
    } finally {
        resolved.binding.dispose?.();
    }
}

/**
 * Prompts copied verbatim from the provider they replace, so a summary or a
 * translation produced through the facade reads the same as one produced before
 * it (providers/AICloudProvider.ts:175-194 and :150-173).
 */
function summarizePrompt(text: string, options?: SummarizeOptions): string {
    const maxLengthInstruction = options?.maxLength ? ` Keep the summary under ${options.maxLength} characters.` : "";

    return `Summarize the following text concisely.${maxLengthInstruction} Return ONLY the summary.\n\n${text}`;
}

export const ai = {
    /**
     * A chat completion. `callLLM` owns the single generateText/streamText call;
     * this owns the binding's lifetime, unless the caller brought its own
     * (a `providerChoice`, or a binding it resolved and will dispose itself).
     */
    async chat(options: CallLLMOptions): Promise<CallLLMResult> {
        if (options.providerChoice || (options.model !== undefined && typeof options.model !== "string")) {
            return callLLM(options);
        }

        return withLanguageBinding(
            { task: options.task ?? "chat", model: options.model, app: options.app },
            (resolved) => callLLM({ ...options, model: resolved })
        );
    },

    /**
     * Batch-first, unlike the deleted single-string embed it replaced: every caller that
     * embedded more than one thing was already looping, and a provider that can
     * embed 2048 vectors per request should not be asked 2048 times.
     */
    async embed(texts: string[], options?: TaskCommonOptions & EmbedOptions): Promise<EmbeddingResult[]> {
        if (texts.length === 0) {
            return [];
        }

        return withBinding(
            { task: "embed", model: options?.model, app: options?.app, needs: "embedding" },
            async (resolved) => {
                const model = resolved.binding.embedding?.(resolved.model.id);

                if (!model) {
                    throw new Error(`${resolved.plugin.id} exposes no embedding model`);
                }

                const vectors =
                    texts.length === 1
                        ? [(await sdkEmbed({ model, value: texts[0] })).embedding]
                        : (await sdkEmbedMany({ model, values: texts })).embeddings;

                return vectors.map((vector) => ({
                    vector: Float32Array.from(vector),
                    dimensions: vector.length,
                }));
            }
        );
    },

    /**
     * Cloud or on-device, one call.
     *
     * `Transcriber` stays the engine: chunking audio too large for a single
     * upload, retrying transient failures, cleaning repetition loops and running
     * local diarization over the WHOLE buffer are none of them vendor-specific,
     * and re-deriving them here would be two implementations of the same subtle
     * rules. What changed underneath is only who gets asked — its provider now
     * comes from `resolveForTask` and a plugin binding.
     */
    async transcribe(
        audio: Buffer | string,
        options?: TaskCommonOptions & TranscribeOptions
    ): Promise<TranscriptionResult> {
        const transcriber = await Transcriber.create({
            ...(options?.model ? { model: options.model } : {}),
            ...(options?.app ? { app: options.app } : {}),
        });

        try {
            return await transcriber.transcribe(audio, options);
        } finally {
            transcriber.dispose();
        }
    },

    /**
     * Speak, out loud. The one entry point that replaced four.
     *
     * `Synthesizer` is the engine — it owns the rate curve, the volume handling,
     * the streaming threshold and the playback — while WHO speaks comes from
     * `resolveForTask` through `app`/`model`. The `provider` selector remains for
     * the callers that genuinely mean "any local one" rather than a named
     * provider, which is what `tools say` has always meant by default.
     */
    async speak(text: string, options?: TaskCommonOptions & SpeakOptions): Promise<void> {
        const synth = await Synthesizer.create({
            ...(options?.provider ? { provider: options.provider } : {}),
            ...(options?.model ? { model: options.model } : {}),
            ...(options?.app ? { app: options.app } : {}),
            ...(options?.apiKey ? { apiKey: options.apiKey } : {}),
        });

        await synth.speak(text, options);
    },

    /** The same resolution, but the audio comes back instead of being played. */
    async synthesize(text: string, options?: TaskCommonOptions & SpeakOptions): Promise<TTSResult> {
        const synth = await Synthesizer.create({
            ...(options?.provider ? { provider: options.provider } : {}),
            ...(options?.model ? { model: options.model } : {}),
            ...(options?.app ? { app: options.app } : {}),
            ...(options?.apiKey ? { apiKey: options.apiKey } : {}),
        });

        return synth.synthesize(text, options);
    },

    async summarize(text: string, options?: TextTaskOptions & SummarizeOptions): Promise<SummarizationResult> {
        return withLanguageBinding(
            { task: "summarize", model: options?.model, provider: options?.provider, app: options?.app },
            async (resolved) => {
                const result = await callLLM({
                    systemPrompt: "",
                    userPrompt: summarizePrompt(text, options),
                    model: resolved,
                });

                return { summary: result.content, originalLength: text.length };
            }
        );
    },

    async translate(text: string, options: TextTaskOptions & TranslateOptions): Promise<TranslationResult> {
        const binding = {
            task: "translate" as const,
            model: options.model,
            provider: options.provider,
            app: options.app,
        };

        return withLanguageBinding(binding, async (resolved) => {
            const result = await callLLM({
                systemPrompt: "",
                userPrompt:
                    `Translate the following text${options.from ? ` from ${options.from}` : ""} to ${options.to}. ` +
                    `Return ONLY the translation.\n\n${text}`,
                model: resolved,
            });

            return {
                text: result.content,
                from: options.from ?? "auto",
                to: options.to,
            };
        });
    },

    /**
     * Image generation.
     *
     * Only the HuggingFace plugin declares the `image` capability today, so in
     * practice this resolves to an `hf-cloud`-style account. The verb exists
     * regardless of how many providers back it: a caller should ask the facade
     * rather than go looking for whichever SDK client happens to be wired up,
     * which is what `tools ai image` still does (src/ai/index.ts:206).
     */
    async image(prompt: string, options?: TaskCommonOptions & ImageOptions): Promise<ImageResult> {
        return withBinding(
            { task: "image", model: options?.model, app: options?.app, needs: "image" },
            async (resolved) => {
                const model = resolved.binding.image?.(resolved.model.id);

                if (!model) {
                    throw new Error(`${resolved.plugin.id} exposes no image model`);
                }

                const result = await sdkGenerateImage({
                    model,
                    prompt,
                    ...(options?.n ? { n: options.n } : {}),
                    ...(options?.size ? { size: options.size } : {}),
                });

                logger.debug(
                    { provider: resolved.plugin.id, model: resolved.model.id, images: result.images.length },
                    "generated images"
                );

                recordImageUsage(resolved, result.images.length, options?.app);

                return {
                    images: result.images.map((image) => image.uint8Array),
                    model: resolved.model.id,
                    provider: resolved.plugin.id,
                };
            }
        );
    },

    /**
     * A video, made to order.
     *
     * It names no default model or account: a default would let a paid model find an account by itself. The answer is
     * the order and not always a file. `why.code` "limit", "yes" or "price" means that nothing was sent and a person
     * decides (`ai/media/person.ts`); an order that was sent lives on when the caller stops waiting.
     */
    async video(prompt: string, options: VideoOptions): Promise<MediaOrder> {
        const { provider, model, account, take, scope = "ai/video", app = "ai-video", ...rest } = options;
        const { signal, changed, checkEveryMs, fetch, ...shape } = rest;
        const wish = await wishFor({
            scope,
            account,
            provider,
            model,
            take,
            fetch,
            ask: { kind: "video", prompt, ...shape },
        });

        return makeMedia(wish, { app, signal, changed, checkEveryMs, fetch });
    },

    /**
     * Realtime sessions are the ai-proxy's job, not a per-call binding's; the
     * design lives in the Realtime plan doc.
     */
    async realtime(): Promise<never> {
        throw new NotImplementedError(
            "ai.realtime()",
            "realtime is an ai-proxy HTTP surface, not a facade verb: POST /v1/realtime/client_secrets then connect (src/ai-proxy/lib/realtime.ts, src/ai-proxy/REALTIME.md)"
        );
    },
};
