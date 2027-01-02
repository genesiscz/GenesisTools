import type { MarkedCues } from "@genesiscz/utils/ai/cues/types";
import type { AITask, AITextToSpeechProvider, TTSOptions, TTSResult, TTSVoice } from "@genesiscz/utils/ai/types";
import { rateLimitAwareDelay, retry } from "@genesiscz/utils/async";
import type { AIProviderType } from "@genesiscz/utils/config/ai.types";
import { SafeJSON } from "@genesiscz/utils/json";
import { APICallError } from "ai";
import { z } from "zod";
import { type SpeechAsk, toldRequest } from "../speech-request";
import { shouldRetrySynthesize, speechRefused } from "../synthesize-retry";
import { logRefusal } from "../voice-service";
import { ZYPHRA_CUES } from "./cues";
import { ZONOS3_SMALL_MODEL, ZYPHRA_PROVIDER_ID, ZyphraClient } from "./ZyphraClient";

const SITE = "zyphra.com";
const SYNTHESIZE_RETRY_DELAY = rateLimitAwareDelay();
/** One request speaks a whole text, so it gets minutes. */
const SPEECH_TIMEOUT_MS = 300_000;
const LIST_TIMEOUT_MS = 30_000;

const clonedSchema = z.array(z.object({ voice_id: z.string(), name: z.string() }));
const defaultSchema = z.array(
    z.object({
        voice_id: z.string(),
        name: z.string(),
        display_name: z.string().nullish(),
        description: z.string().nullish(),
        language: z.string().nullish(),
    })
);

export interface AIZyphraTextToSpeechProviderOptions {
    /** Of the account that was chosen. Absent: the accounts are asked. */
    apiKey?: string;
    modelId?: string;
    site?: Pick<ZyphraClient, "fetch" | "isConfigured" | "requireKey">;
}

/**
 * The locale that spells out numbers and dates. Only the default of the API is known to be taken, so every other language
 * goes without.
 */
const textNormOf = (language: string | undefined): string | null =>
    language?.toLowerCase().startsWith("en") ? "en_us" : null;

function refusalSentence(status: number, said: string): string {
    if (/voice_not_found/.test(said)) {
        return `The voice was not found at ${SITE} (${status}). Learn it again, or choose another voice.`;
    }

    if (/model_not_found/.test(said)) {
        return `${SITE} does not offer ZONOS3-Small to this account.`;
    }

    if (status === 401 || status === 403) {
        return `${SITE} does not take the key of this account (${status}).`;
    }

    if (status === 429) {
        return `${SITE} takes no more requests from this account for now (429). Try again later.`;
    }

    return `${SITE} did not speak this sentence (${status}).`;
}

/**
 * A refusal repeats itself, and each repeat can count against a limit. A request whose time ran out may be paid already,
 * so it is not sent again.
 */
function shouldRetry(error: unknown): boolean {
    if (APICallError.isInstance(error)) {
        return (error.statusCode ?? 0) >= 500;
    }

    return !(error instanceof Error && error.name === "TimeoutError") && shouldRetrySynthesize(error);
}

/** Speaks with ZONOS3-Small at Zyphra. It answers WAV, whatever format was asked. */
export class AIZyphraTextToSpeechProvider implements AITextToSpeechProvider {
    readonly type: AIProviderType = "zyphra";
    readonly cues: MarkedCues = ZYPHRA_CUES;
    private readonly site: Pick<ZyphraClient, "fetch" | "isConfigured" | "requireKey">;
    private readonly modelId: string;

    constructor({ apiKey, modelId, site }: AIZyphraTextToSpeechProviderOptions = {}) {
        this.site = site ?? new ZyphraClient(apiKey);
        this.modelId = modelId ?? ZONOS3_SMALL_MODEL;
    }

    async isAvailable(): Promise<boolean> {
        return this.site.isConfigured();
    }

    supports(task: AITask): boolean {
        return task === "tts";
    }

    async synthesize(text: string, options?: TTSOptions): Promise<TTSResult> {
        return retry(() => toldRequest(this.askOf(text, options), () => this.synthesizeOnce(text, options)), {
            maxAttempts: options?.tries ?? 3,
            getDelay: SYNTHESIZE_RETRY_DELAY,
            shouldRetry,
        });
    }

    async listVoices(): Promise<TTSVoice[]> {
        const [cloned, builtIn] = await Promise.all([
            this.list("/audio/cloned-voices"),
            this.list("/audio/default-voices"),
        ]);
        return [
            ...clonedSchema.parse(cloned).map(({ voice_id, name }) => ({ id: voice_id, name })),
            ...defaultSchema.parse(builtIn).map((voice) => ({
                id: voice.voice_id,
                name: voice.display_name ?? voice.name,
                description: voice.description ?? undefined,
                locale: voice.language ?? undefined,
            })),
        ];
    }

    private async list(path: string): Promise<unknown> {
        const response = await this.site.fetch(path, { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });

        if (!response.ok) {
            await logRefusal(response, ZYPHRA_PROVIDER_ID, "the voices were not listed");
            throw new Error(`${SITE} did not list the voices (${response.status}).`);
        }

        return SafeJSON.parse(await response.text(), { strict: true });
    }

    private askOf(text: string, options?: TTSOptions): SpeechAsk {
        return {
            model: this.modelId,
            characters: text.length,
            onRequest: options?.onRequest,
            before: () => this.site.requireKey(),
        };
    }

    private async synthesizeOnce(text: string, options?: TTSOptions): Promise<TTSResult> {
        const signal = AbortSignal.timeout(SPEECH_TIMEOUT_MS);
        const response = await this.site.fetch("/audio/speech", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal,
            body: SafeJSON.stringify({
                model: this.modelId,
                input: text,
                // Without a voice the model speaks with its own.
                ...(options?.voice ? { voice: options.voice } : {}),
                response_format: "wav",
                text_norm: options?.textNormalization === false ? null : textNormOf(options?.language),
            }),
        });

        if (!response.ok) {
            const said = await logRefusal(response, ZYPHRA_PROVIDER_ID, "no sound was made");
            // The time can also run out while the refusal is read, and then the request counts as one whose time ran out.
            signal.throwIfAborted();
            throw speechRefused(refusalSentence(response.status, said), response);
        }

        return { audio: Buffer.from(await response.arrayBuffer()), contentType: "audio/wav" };
    }
}
