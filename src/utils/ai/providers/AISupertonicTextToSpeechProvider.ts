import type { AITask, AITextToSpeechProvider, TTSOptions, TTSResult, TTSVoice } from "@genesiscz/utils/ai/types";
import { pcm16, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import type { AIProviderType } from "@genesiscz/utils/config/ai.types";
import { SUPERTONIC_VOICES, type SupertonicModel, supertonic } from "../local/runtimes/sherpa/supertonic";

/** The free voices that this Mac speaks with Supertonic 3. It answers WAV, whatever format was asked. */
export class AISupertonicTextToSpeechProvider implements AITextToSpeechProvider {
    readonly type: AIProviderType = "supertonic";

    constructor(private readonly model: SupertonicModel = supertonic) {}

    async isAvailable(): Promise<boolean> {
        return this.model.present();
    }

    supports(task: AITask): boolean {
        return task === "tts";
    }

    async synthesize(text: string, options?: TTSOptions): Promise<TTSResult> {
        const { samples, sampleRate } = await this.model.speak({
            text,
            voice: options?.voice ?? SUPERTONIC_VOICES[0],
            // "cs-CZ" is "cs" for this model.
            language: options?.language?.split("-")[0] ?? "en",
        });
        return { audio: wavOfPcm16(pcm16([samples]), sampleRate), contentType: "audio/wav" };
    }

    async listVoices(): Promise<TTSVoice[]> {
        return SUPERTONIC_VOICES.map((id) => ({ id, name: id }));
    }
}
