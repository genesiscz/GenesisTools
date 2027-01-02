import type { MarkedCues } from "@genesiscz/utils/ai/cues/types";
import type { AITask, AITextToSpeechProvider, TTSOptions, TTSResult } from "@genesiscz/utils/ai/types";
import { rateLimitAwareDelay, retry } from "@genesiscz/utils/async";
import { joinWavs } from "@genesiscz/utils/audio/wav";
import type { AIProviderType } from "@genesiscz/utils/config/ai.types";
import { SafeJSON } from "@genesiscz/utils/json";
import { splitAtSentences } from "@genesiscz/utils/text/sentences";
import { toldRequest } from "../speech-request";
import { speechRefused } from "../synthesize-retry";
import { logRefusal } from "../voice-service";

const SYNTHESIZE_RETRY_DELAY = rateLimitAwareDelay();
/** A sound that cannot be the whole text is made once more, with another seed. */
const SOUND_TRIES = 2;

/** A server that speaks ZONOS3-Small, by its address and key. */
export interface Zonos3SmallSite {
    fetch(path: string, init?: RequestInit): Promise<Response>;
}

/** Only what two servers of the model spell differently. */
export interface Zonos3SmallDialect {
    readonly type: AIProviderType;
    readonly providerId: string;
    readonly path: string;
    readonly cues: MarkedCues;
    readonly timeoutMs: number;
    /** The longest text of one request. Absent: any. */
    readonly maxChars?: number;
    body(request: { text: string; model: string; options?: TTSOptions }): Record<string, unknown>;
    refusal(status: number, said: string): string;
    shouldRetry(error: unknown): boolean;
    /** Whether a sound cannot be the whole of this text, so it is asked once more. */
    isCut?(audio: Buffer, text: string): boolean;
}

export interface Zonos3SmallOptions {
    modelId: string;
    /** Before the first request: a key that is missing ends the wait at once. */
    before?: () => Promise<unknown>;
    isAvailable?: () => Promise<boolean>;
}

/** Speaks with ZONOS3-Small behind any door. It answers WAV, whatever format was asked. */
export class Zonos3SmallSpeech implements AITextToSpeechProvider {
    readonly type: AIProviderType;
    readonly cues: MarkedCues;

    constructor(
        protected readonly site: Zonos3SmallSite,
        private readonly dialect: Zonos3SmallDialect,
        private readonly options: Zonos3SmallOptions
    ) {
        this.type = dialect.type;
        this.cues = dialect.cues;
    }

    async isAvailable(): Promise<boolean> {
        return this.options.isAvailable ? this.options.isAvailable() : true;
    }

    supports(task: AITask): boolean {
        return task === "tts";
    }

    async synthesize(text: string, options?: TTSOptions): Promise<TTSResult> {
        const parts = this.dialect.maxChars ? splitAtSentences(text, this.dialect.maxChars) : [text];
        const results: TTSResult[] = [];

        for (const part of parts) {
            results.push(await this.synthesizePart(part, options));
        }

        if (results.length === 1) {
            return results[0];
        }

        const audio = joinWavs(results.map((result) => result.audio));

        if (!audio) {
            throw new Error("The parts of the sound cannot be put together.");
        }

        return { audio, contentType: "audio/wav" };
    }

    private async synthesizePart(text: string, options?: TTSOptions): Promise<TTSResult> {
        for (let attempt = 1; ; attempt++) {
            const result = await retry(() => this.told(text, options), {
                maxAttempts: options?.tries ?? 3,
                getDelay: SYNTHESIZE_RETRY_DELAY,
                shouldRetry: (error) => this.dialect.shouldRetry(error),
            });

            if (!this.dialect.isCut?.(result.audio, text)) {
                return result;
            }

            if (attempt >= SOUND_TRIES) {
                throw new Error("No whole sound was made of this sentence, also with another seed.");
            }
        }
    }

    private told(text: string, options?: TTSOptions): Promise<TTSResult> {
        const ask = {
            model: this.options.modelId,
            characters: text.length,
            onRequest: options?.onRequest,
            before: () => this.options.before?.() ?? Promise.resolve(),
        };
        return toldRequest(ask, () => this.synthesizeOnce(text, options));
    }

    private async synthesizeOnce(text: string, options?: TTSOptions): Promise<TTSResult> {
        const signal = AbortSignal.timeout(this.dialect.timeoutMs);
        const response = await this.site.fetch(this.dialect.path, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal,
            body: SafeJSON.stringify(this.dialect.body({ text, model: this.options.modelId, options })),
        });

        if (!response.ok) {
            const said = await logRefusal(response, this.dialect.providerId, "no sound was made");
            // The time can also run out while the refusal is read, and then the request counts as one whose time ran out.
            signal.throwIfAborted();
            throw speechRefused(this.dialect.refusal(response.status, said), response);
        }

        return { audio: Buffer.from(await response.arrayBuffer()), contentType: "audio/wav" };
    }
}
