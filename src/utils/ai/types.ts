import type { AIProviderType, AITask, TaskConfig } from "@genesiscz/utils/config/ai.types";
import type { CuePerformer } from "./cues/types";

// Re-export canonical types from unified config
export type { AIProviderType, AITask, TaskConfig };

export interface AIProvider {
    readonly type: AIProviderType;
    isAvailable(): Promise<boolean>;
    supports(task: AITask): boolean;
    dispose?(): void;
}

/** Unified model metadata — single source of truth for all AI tasks. */
export interface ModelEntry {
    id: string;
    name: string;
    task: AITask;
    provider: "ollama" | "local-hf" | "darwinkit" | "coreml" | "cloud" | "google" | "openai" | "groq" | "openrouter";
    params?: string;
    dimensions?: number;
    contextLength?: number;
    charsPerToken?: number;
    speed: "fast" | "medium" | "slow";
    ramGB: number;
    license: string;
    bestFor?: string[];
    description: string;
    installCmd?: string;
    taskPrefix?: { document: string; query: string };
}

export type ProgressPhase = "download" | "load" | "transcribe";

export interface ProgressInfo {
    phase: ProgressPhase;
    /** 0–100, or undefined if indeterminate */
    percent?: number;
    /** Human-readable status message */
    message: string;
}

export type OnProgress = (info: ProgressInfo) => void;

export interface TranscriptionSegment {
    text: string;
    start: number;
    end: number;
    speaker?: string;
}

export type OnSegment = (segment: TranscriptionSegment) => void;

export interface TranscribeOptions {
    language?: string;
    format?: "text" | "json" | "srt" | "vtt";
    model?: string;
    onProgress?: OnProgress;
    /** Called per chunk as transcription progresses. Text may differ slightly from final result at chunk boundaries. */
    onSegment?: OnSegment;
    /** Language detection config. Only used when `language` is not set. */
    languageDetection?: import("./LanguageDetector").LanguageDetectorOptions;
    /**
     * Called after language auto-detection. Return a language code to override,
     * or undefined to accept the detected language. Used for interactive confirmation.
     */
    confirmLanguage?: (detected: import("./LanguageDetector").LanguageDetectionResult) => Promise<string | undefined>;
    /**
     * Whisper generation thresholds. Tune these for different audio types:
     * - Multi-speaker / background speech: lower noSpeechThreshold (e.g. 0.3), raise logprobThreshold (e.g. -0.5)
     * - Noisy recordings: raise compressionRatioThreshold (e.g. 2.0)
     * - Clean single-speaker: defaults work well
     */
    thresholds?: WhisperThresholds;
    /** Enable speaker diarization (Deepgram native; local pyannote otherwise). */
    diarize?: boolean;
    /** Expected speaker count for diarization clustering; omit/0 = auto-detect. */
    speakers?: number;
    /** Enable smart formatting/punctuation (Deepgram). */
    smartFormat?: boolean;
    /** Post-process repetition-loop cleanup. Default true; --no-clean disables. */
    clean?: boolean;
    /** Stops the transcription: a provider that sends the audio over the network passes it to its request. */
    signal?: AbortSignal;
}

export interface WhisperThresholds {
    /** Skip segments where P(no_speech) exceeds this. Lower = more sensitive to quiet speech. Default: 0.45 */
    noSpeechThreshold?: number;
    /** Discard chunks below this log-probability. Higher (less negative) = stricter. Default: -1.0 */
    logprobThreshold?: number;
    /** Discard chunks with compression ratio above this. Catches repetitive hallucinations. Default: 1.8 */
    compressionRatioThreshold?: number;
    /** Block repeating N-grams of this size. 0 = disabled. Default: 3 */
    noRepeatNgramSize?: number;
    /** Use previous chunk text as conditioning context. false = prevents hallucination cascades. Default: false */
    conditionOnPrevTokens?: boolean;
}

export interface TranscriptionResult {
    text: string;
    segments?: TranscriptionSegment[];
    language?: string;
    duration?: number;
}

/**
 * Structural type for any AI SDK transcription provider instance.
 *
 * Every provider (openai, groq, deepgram, assemblyai, gladia,
 * openrouter-via-openai) exposes a `transcription(modelId)` factory;
 * `transcriptionModel` is the older `ProviderV2` spec name kept as a
 * fallback. This avoids pinning to `ProviderV2`, which `ProviderV3`
 * providers (deepgram, groq) are not assignable to even though their
 * models are interop-compatible with `ai@5`'s `transcribe()` at runtime.
 */
export interface TranscriptionCapableProvider {
    transcription?: (modelId: string) => unknown;
    transcriptionModel?: (modelId: string) => unknown;
}

/** Chunk emitted by transformers.js chunk_callback during ASR pipeline processing */
export interface TranscriptionChunk {
    text: string;
    timestamp: [number, number | null];
}

/** Progress info from HuggingFace transformers.js model download */
export interface HfDownloadProgress {
    status: string;
    file?: string;
    loaded?: number;
    total?: number;
}

export interface TranslateOptions {
    from?: string;
    to: string;
    model?: string;
}

export interface TranslationResult {
    text: string;
    from: string;
    to: string;
}

export interface SummarizeOptions {
    maxLength?: number;
    model?: string;
}

export interface SummarizationResult {
    summary: string;
    originalLength: number;
}

export interface AITranscriptionProvider extends AIProvider {
    transcribe(audio: Buffer, options?: TranscribeOptions): Promise<TranscriptionResult>;
    /** Streaming variant — paces audio frames over WebSocket and emits onSegment per finalized chunk. */
    transcribeStream?(audio: Buffer, options?: TranscribeOptions): Promise<TranscriptionResult>;
}

/** A word that an engine spoke, with its place in the sound. */
export interface SpokenWord {
    word: string;
    /** Seconds from the start of the sound. */
    start: number;
    end: number;
    /** The time was worked out from the letters and not named by the engine. */
    estimated?: boolean;
}

/** One request for speech that went to a service, as the engine saw it. */
export interface SpeechRequest {
    /** The name of the model as the service bills it. */
    model: string;
    /** The length of the text that was sent, with the marks of its cues. */
    characters: number;
    /** What the service counted in its own unit, when it says so. */
    credits?: number;
    /** From the sending to the last byte. */
    ms: number;
    /** One short reason when it went out and brought no sound. */
    failed?: string;
}

export interface TTSOptions {
    /** Provider-specific voice id (xai: "eve" | "ara" | "rex" | "sal" | "leo"). */
    voice?: string;
    /** BCP-47 language code, or "auto". */
    language?: string;
    /** Output container codec. v1 ships only formats afplay handles natively. */
    format?: "mp3" | "wav";
    /** Enable provider-side text normalization (numbers, abbreviations -> spoken form). */
    textNormalization?: boolean;
    /** Force WebSocket streaming path even if text fits in REST limit. */
    stream?: boolean;
    /** Ask for the times of the words. An engine that cannot name them leaves `TTSResult.words` out. */
    words?: true;
    /** How often a failed request goes out. Cloud engines try three times by default, and a second one can be a second bill. */
    tries?: number;
    /** Called for each request that went to a service, also for a repeated and for a failed one. A voice of this Mac calls it never. */
    onRequest?: (request: SpeechRequest) => void;
}

export interface TTSResult {
    audio: Buffer;
    /** Response Content-Type — used to pick the temp-file extension for playback. */
    contentType: string;
    /** The times of the words, only when `TTSOptions.words` asked for them and the engine names them. */
    words?: SpokenWord[];
    /** One sentence for the person when the engine doubts what it made. */
    note?: string;
}

export interface TTSVoice {
    id: string;
    name: string;
    description?: string;
    locale?: string;
}

export interface AITextToSpeechProvider extends AIProvider {
    synthesize(text: string, options?: TTSOptions): Promise<TTSResult>;
    /**
     * Streaming variant — yields audio chunks as they arrive (WebSocket or chunked HTTP).
     * Bypasses REST text-length limits and enables real-time piped playback.
     * Returns a named object so callers can get contentType without consuming the stream first.
     */
    synthesizeStream?(text: string, options?: TTSOptions): { audio: AsyncIterable<Uint8Array>; contentType: string };
    /**
     * Native speak short-circuit — plays audio directly to speakers without a buffer roundtrip.
     * Implemented by local providers (e.g. macOS) that can pipe straight to the audio subsystem.
     */
    speak?(text: string, options?: TTSOptions & { volume?: number; rate?: number; wait?: boolean }): Promise<void>;
    listVoices?(): Promise<TTSVoice[]>;
    /** What it does with the cues in a text, such as "[whisper]". Without this only the pauses are made (see `cues/`). */
    readonly cues?: CuePerformer;
    /**
     * Loudness offset (dB) applied during playback so that --volume 100 matches macOS native `say`
     * perceived loudness. Cloud TTS sources are typically mastered quieter than native speech
     * synthesis; positive values boost. Bounded to ≤24 dB by the player and combined with a peak
     * limiter so the boost never clips. Omit (or set 0) for sources already matched to native.
     */
    readonly loudnessOffsetDb?: number;
}

export interface AITranslationProvider extends AIProvider {
    translate(text: string, options: TranslateOptions): Promise<TranslationResult>;
}

export interface AISummarizationProvider extends AIProvider {
    summarize(text: string, options?: SummarizeOptions): Promise<SummarizationResult>;
}

export interface EmbeddingResult {
    vector: Float32Array;
    dimensions: number;
}

export interface EmbedOptions {
    language?: string;
    model?: string;
}

export interface AIEmbeddingProvider extends AIProvider {
    embed(text: string, options?: EmbedOptions): Promise<EmbeddingResult>;
    /** Batch embed multiple texts in a single provider call. Optional -- falls back to sequential embed(). */
    embedBatch?(texts: string[], options?: EmbedOptions): Promise<EmbeddingResult[]>;
    readonly dimensions: number;
}
