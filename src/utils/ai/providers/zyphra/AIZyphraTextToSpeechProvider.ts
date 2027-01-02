import type { TTSVoice } from "@genesiscz/utils/ai/types";
import { SafeJSON } from "@genesiscz/utils/json";
import { APICallError } from "ai";
import { z } from "zod";
import { shouldRetrySynthesize } from "../synthesize-retry";
import { logRefusal } from "../voice-service";
import { type Zonos3SmallDialect, Zonos3SmallSpeech } from "../zonos3-small/engine";
import { ZYPHRA_CUES } from "./cues";
import { ZONOS3_SMALL_MODEL, ZYPHRA_PROVIDER_ID, ZyphraClient } from "./ZyphraClient";

const SITE = "zyphra.com";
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

/** What Zyphra spells differently: a voice by its id, a locale for numbers, and its own words of refusal. */
const zyphraDialect: Zonos3SmallDialect = {
    type: "zyphra",
    providerId: ZYPHRA_PROVIDER_ID,
    path: "/audio/speech",
    cues: ZYPHRA_CUES,
    timeoutMs: SPEECH_TIMEOUT_MS,
    body: ({ text, model, options }) => ({
        model,
        input: text,
        // Without a voice the model speaks with its own.
        ...(options?.voice ? { voice: options.voice } : {}),
        response_format: "wav",
        text_norm: options?.textNormalization === false ? null : textNormOf(options?.language),
    }),
    refusal: refusalSentence,
    shouldRetry,
};

/** Speaks with ZONOS3-Small at Zyphra. */
export class AIZyphraTextToSpeechProvider extends Zonos3SmallSpeech {
    constructor({ apiKey, modelId, site }: AIZyphraTextToSpeechProviderOptions = {}) {
        const client = site ?? new ZyphraClient(apiKey);
        super(client, zyphraDialect, {
            modelId: modelId ?? ZONOS3_SMALL_MODEL,
            before: () => client.requireKey(),
            isAvailable: () => client.isConfigured(),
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
}
