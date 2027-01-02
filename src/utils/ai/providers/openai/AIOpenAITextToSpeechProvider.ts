import type { AITask, AITextToSpeechProvider, TTSOptions, TTSResult, TTSVoice } from "@genesiscz/utils/ai/types";
import { rateLimitAwareDelay, retry } from "@genesiscz/utils/async";
import type { AIProviderType } from "@genesiscz/utils/config/ai.types";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { providerApiKey } from "../resolve";
import { type SpeechAsk, toldRequest, toldStream } from "../speech-request";
import { shouldRetrySynthesize, speechRefused } from "../synthesize-retry";

const BASE_URL = "https://api.openai.com/v1";
const MAX_INPUT_CHARS = 4096;

const SUPPORTED_TASKS: ReadonlySet<AITask> = new Set(["tts"]);
const SYNTHESIZE_RETRY_DELAY = rateLimitAwareDelay();

const DEFAULT_VOICES_TTS_1: TTSVoice[] = [
    { id: "alloy", name: "alloy", description: "Neutral, conversational" },
    { id: "echo", name: "echo", description: "Smooth male" },
    { id: "fable", name: "fable", description: "Expressive narrator" },
    { id: "onyx", name: "onyx", description: "Deep male" },
    { id: "nova", name: "nova", description: "Energetic female" },
    { id: "shimmer", name: "shimmer", description: "Warm female" },
];

/** The first two TTS models take only the first six voices; every later one takes them all. */
const LEGACY_TTS_MODELS: ReadonlySet<string> = new Set(["tts-1", "tts-1-hd"]);

const GPT_4O_VOICES: TTSVoice[] = [
    ...DEFAULT_VOICES_TTS_1,
    { id: "ash", name: "ash" },
    { id: "ballad", name: "ballad" },
    { id: "coral", name: "coral" },
    { id: "sage", name: "sage" },
    { id: "verse", name: "verse" },
];

function pickContentType(format?: TTSOptions["format"]): string {
    if (format === "wav") {
        return "audio/wav";
    }

    return "audio/mpeg";
}

/**
 * The openai accounts first (a vault key, or the variable an account opted into),
 * then OPENAI_API_KEY with a warning. Reading the environment alone left a
 * process started without the shell's exports (Genesis.app, a launchd job) with
 * no key even when an account held one.
 */
function readApiKey(): Promise<string> {
    return providerApiKey("openai");
}

export interface AIOpenAITextToSpeechProviderOptions {
    /** A key the caller already resolved for one account; skips the provider ladder. */
    apiKey?: string;
    /** Used when a call names no model. */
    modelId?: string;
}

function resolveModel(modelOpt?: string): string {
    return modelOpt ?? "tts-1";
}

export class AIOpenAITextToSpeechProvider implements AITextToSpeechProvider {
    readonly type: AIProviderType = "openai";
    private readonly apiKey?: string;
    private readonly modelId?: string;

    constructor(options?: AIOpenAITextToSpeechProviderOptions) {
        this.apiKey = options?.apiKey?.trim() || undefined;
        this.modelId = options?.modelId;
    }

    private readApiKey(): Promise<string> {
        return this.apiKey ? Promise.resolve(this.apiKey) : readApiKey();
    }

    async isAvailable(): Promise<boolean> {
        try {
            await this.readApiKey();
            return true;
        } catch (err) {
            logger.debug({ err }, "openai has no usable credential");
            return false;
        }
    }

    supports(task: AITask): boolean {
        return SUPPORTED_TASKS.has(task);
    }

    async synthesize(text: string, options?: TTSOptions & { model?: string }): Promise<TTSResult> {
        if (text.length > MAX_INPUT_CHARS) {
            throw new Error(
                `OpenAI TTS text exceeds ${MAX_INPUT_CHARS}-character limit. Split the input into smaller requests.`
            );
        }

        return retry(() => toldRequest(this.askOf(text, options), () => this.synthesizeOnce(text, options)), {
            maxAttempts: options?.tries ?? 3,
            getDelay: SYNTHESIZE_RETRY_DELAY,
            shouldRetry: shouldRetrySynthesize,
        });
    }

    private askOf(text: string, options?: TTSOptions & { model?: string }): SpeechAsk {
        return {
            model: resolveModel(options?.model ?? this.modelId),
            characters: text.length,
            onRequest: options?.onRequest,
            before: () => this.readApiKey(),
        };
    }

    private async synthesizeOnce(text: string, options?: TTSOptions & { model?: string }): Promise<TTSResult> {
        const apiKey = await this.readApiKey();
        const format = options?.format ?? "mp3";
        const body = {
            model: resolveModel(options?.model ?? this.modelId),
            input: text,
            voice: options?.voice ?? "alloy",
            response_format: format,
        };

        const response = await fetch(`${BASE_URL}/audio/speech`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: SafeJSON.stringify(body),
        });

        if (!response.ok) {
            const errBody = await response.text().catch(() => "");
            throw speechRefused(
                `OpenAI TTS failed: ${response.status} ${response.statusText} — ${errBody.slice(0, 500)}`,
                response
            );
        }

        const arrayBuffer = await response.arrayBuffer();
        const contentType = response.headers.get("content-type") ?? pickContentType(format);
        return { audio: Buffer.from(arrayBuffer), contentType };
    }

    /** HTTP chunked streaming — yields response.body chunks as they arrive. */
    synthesizeStream(
        text: string,
        options?: TTSOptions & { model?: string }
    ): { audio: AsyncIterable<Uint8Array>; contentType: string } {
        if (text.length > MAX_INPUT_CHARS) {
            throw new Error(
                `OpenAI TTS text exceeds ${MAX_INPUT_CHARS}-character limit. Split the input into smaller requests.`
            );
        }

        const format = options?.format ?? "mp3";
        const body = {
            model: resolveModel(options?.model ?? this.modelId),
            input: text,
            voice: options?.voice ?? "alloy",
            response_format: format,
        };

        const readKey = () => this.readApiKey();
        const speak = async function* (): AsyncIterable<Uint8Array> {
            const apiKey = await readKey();
            const response = await fetch(`${BASE_URL}/audio/speech`, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: SafeJSON.stringify(body),
            });

            if (!response.ok) {
                const errBody = await response.text().catch(() => "");
                throw speechRefused(
                    `OpenAI TTS failed: ${response.status} ${response.statusText} — ${errBody.slice(0, 500)}`,
                    response
                );
            }

            if (!response.body) {
                throw new Error("OpenAI TTS: response.body is null");
            }

            const reader = response.body.getReader();

            try {
                while (true) {
                    const { value, done } = await reader.read();

                    if (done) {
                        return;
                    }

                    if (value && value.byteLength > 0) {
                        yield value;
                    }
                }
            } finally {
                try {
                    reader.releaseLock();
                } catch (err) {
                    logger.debug(`OpenAI TTS reader release: ${err}`);
                }
            }
        };

        return { audio: toldStream(this.askOf(text, options), speak), contentType: pickContentType(format) };
    }

    async listVoices(options?: { model?: string }): Promise<TTSVoice[]> {
        const model = resolveModel(options?.model ?? this.modelId);
        return LEGACY_TTS_MODELS.has(model) ? DEFAULT_VOICES_TTS_1 : GPT_4O_VOICES;
    }
}
