import type { AITask, AITextToSpeechProvider, TTSOptions, TTSResult, TTSVoice } from "@genesiscz/utils/ai/types";
import type { AIProviderType } from "@genesiscz/utils/config/ai.types";
import { type Zonos3Engine, zonos3 } from "../local/runtimes/zonos3/engine";
import { spokenLanguage } from "../voices/spoken-language";

/** Speaks with a voice that was learned on this Mac, by ZONOS3-Mini. It answers WAV, whatever format was asked. */
export class AIZonos3TextToSpeechProvider implements AITextToSpeechProvider {
    readonly type: AIProviderType = "zonos3";

    constructor(private readonly engine: Zonos3Engine = zonos3) {}

    async isAvailable(): Promise<boolean> {
        return this.engine.present();
    }

    supports(task: AITask): boolean {
        return task === "tts";
    }

    async synthesize(text: string, options?: TTSOptions): Promise<TTSResult> {
        const asked = options?.language;
        const language = asked === "auto" ? (own: string) => spokenLanguage(text, own) : asked;
        const { wav, note } = await this.engine.speak({ text, voice: options?.voice, language });
        return { audio: Buffer.from(wav), contentType: "audio/wav", ...(note ? { note } : {}) };
    }

    async listVoices(): Promise<TTSVoice[]> {
        return this.engine.voices().map(({ id, name, language, way }) => ({
            id,
            name,
            locale: language,
            description: way === "codes" ? "Learned from the exact codes" : "Learned from the voice fingerprint",
        }));
    }
}
