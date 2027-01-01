import { withCues } from "../cues/perform";
import type { AITextToSpeechProvider } from "../types";
import { AIMacOSTextToSpeechProvider } from "./AIMacOSTextToSpeechProvider";
import { AISupertonicTextToSpeechProvider } from "./AISupertonicTextToSpeechProvider";
import { AIZonos3TextToSpeechProvider } from "./AIZonos3TextToSpeechProvider";
import { AIElevenLabsTextToSpeechProvider } from "./elevenlabs/AIElevenLabsTextToSpeechProvider";
import { AIOpenAITextToSpeechProvider } from "./openai/AIOpenAITextToSpeechProvider";
import { AIXAITextToSpeechProvider } from "./xai/AIXAITextToSpeechProvider";
import { AIZyphraTextToSpeechProvider } from "./zyphra/AIZyphraTextToSpeechProvider";

/**
 * Plugin id → the full-fat TTS engine behind it.
 *
 * The other three tasks reach their provider through the binding alone, because
 * an embedding or a transcript is fully described by the ai-sdk shape. Speech is
 * not: `SpeechModelV3` is text-in/audio-out, and the three things that decide
 * how `tools say` actually sounds live outside it —
 *
 *   - macOS `speak()` pipes to the speakers with the `[[volm]]` directive, so
 *     `--volume` costs no temp file (providers/AIMacOSTextToSpeechProvider.ts:31);
 *   - xAI streams over WebSocket for anything past the REST length limit;
 *   - each cloud voice needs a loudness offset to match native `say` at the same
 *     `--volume` (providers/xai/AIXAITextToSpeechProvider.ts:51).
 *
 * Squeezing those through `speech()` would mean deleting them. So the binding
 * still exposes `speech()` for byte-level consumers (via `toSpeechModel`), and
 * `Synthesizer` — the engine that owns rate, volume, streaming and playback —
 * reaches the rich provider through this table. The two agree on WHO because
 * both are keyed by the plugin id the resolution ladder chose.
 *
 * This table is the seam that dies in Phase 10 with the rest of the legacy
 * provider classes; until then it is the honest way to keep the behaviour.
 */
const ENGINES: Record<string, (options: SpeechEngineOptions) => AITextToSpeechProvider> = {
    macos: () => new AIMacOSTextToSpeechProvider(),
    supertonic: () => new AISupertonicTextToSpeechProvider(),
    zonos3: () => new AIZonos3TextToSpeechProvider(),
    xai: ({ apiKey }) => new AIXAITextToSpeechProvider({ apiKey }),
    openai: ({ apiKey, modelId }) => new AIOpenAITextToSpeechProvider({ apiKey, modelId }),
    elevenlabs: ({ apiKey, modelId }) => new AIElevenLabsTextToSpeechProvider({ apiKey, modelId }),
    zyphra: ({ apiKey, modelId }) => new AIZyphraTextToSpeechProvider({ apiKey, modelId }),
};

export interface SpeechEngineOptions {
    /**
     * The key of one account the caller chose (`tools say --account`). Without it
     * each cloud engine walks the provider ladder (`providerApiKey`) itself.
     */
    apiKey?: string;
    /** The model of a media order. Absent: the engine takes its own default. */
    modelId?: string;
}

/** The engine for a plugin id, or undefined when that provider does not speak. It reads the cues in a text: see `cues/`. */
export function speechEngineFor(
    providerId: string,
    options: SpeechEngineOptions = {}
): AITextToSpeechProvider | undefined {
    const engine = ENGINES[providerId]?.(options);
    return engine && withCues(engine);
}

/** Plugin ids this table can build an engine for. */
export function speechEngineIds(): string[] {
    return Object.keys(ENGINES);
}
