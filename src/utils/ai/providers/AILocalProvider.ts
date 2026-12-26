import { toFloat32Audio } from "@genesiscz/utils/audio/converter";
import { logger } from "@genesiscz/utils/logger";
import { importStorePackage } from "@genesiscz/utils/package-store";
import { Stopwatch } from "@genesiscz/utils/Stopwatch";
import {
    createLanguageDetector,
    type LanguageDetectionResult,
    type LanguageDetector,
    type LanguageDetectorOptions,
    type LanguageShare,
    whisperLanguageShares,
} from "../LanguageDetector";
import { type PipelineInstance, TransformersJsRuntime } from "../local/runtimes/transformers-js";
import { getDefaultModel } from "../ModelManager";
import type {
    AIEmbeddingProvider,
    AISummarizationProvider,
    AITask,
    AITranscriptionProvider,
    AITranslationProvider,
    EmbeddingResult,
    EmbedOptions,
    OnProgress,
    SummarizationResult,
    SummarizeOptions,
    TranscribeOptions,
    TranscriptionResult,
    TranslateOptions,
    TranslationResult,
} from "../types";

const SUPPORTED_TASKS: AITask[] = ["transcribe", "translate", "summarize", "embed"];

/**
 * Adapter over the transformers.js runtime: this class owns the task shapes
 * (whisper streaming, anti-hallucination thresholds, batch reshaping), the
 * runtime owns pipeline loading, caching and the ONNX error-recovery paths.
 */
export class AILocalProvider
    implements AITranscriptionProvider, AITranslationProvider, AISummarizationProvider, AIEmbeddingProvider
{
    readonly type = "local-hf" as const;
    readonly dimensions = 384;
    private readonly runtime: TransformersJsRuntime;

    /** A benchmark passes a runtime that starts the model another way. */
    constructor(options: { runtime?: TransformersJsRuntime } = {}) {
        this.runtime = options.runtime ?? new TransformersJsRuntime();
    }
    private langDetector: LanguageDetector | null = null;

    async isAvailable(): Promise<boolean> {
        return true;
    }

    supports(task: AITask): boolean {
        return SUPPORTED_TASKS.includes(task);
    }

    async transcribe(audio: Buffer, options?: TranscribeOptions): Promise<TranscriptionResult> {
        const onProgress = options?.onProgress;

        onProgress?.({ phase: "transcribe", message: "Converting audio..." });
        const audioData = await toFloat32Audio(audio);

        // whisper-large-v3-turbo: full large-v3 encoder (128 mel bins, 5M+ hours training data)
        // with only 4 decoder layers — near-large-v3 quality at ~2x speed. ~1.5GB (fp16 enc + q4 dec).
        // whisper-small was producing garbage for non-English (Czech especially).
        const model =
            options?.model ?? getDefaultModel("transcribe", "local-hf") ?? "onnx-community/whisper-large-v3-turbo";

        // Auto-detect language if not specified
        let language = options?.language;

        if (!language) {
            onProgress?.({ phase: "transcribe", message: "Detecting language..." });
            const detected = await this.detectLanguage(audioData, { model, driver: options?.languageDetection });
            language = detected.language;

            onProgress?.({
                phase: "transcribe",
                message: `Detected: ${language} (${Math.round(detected.confidence * 100)}% via ${detected.driver})`,
            });

            // Allow caller to confirm/override the detected language (interactive prompt)
            if (options?.confirmLanguage) {
                const confirmed = await options.confirmLanguage(detected);

                if (confirmed) {
                    language = confirmed;
                }
            }
        }

        const pipe = await this.getPipeline("automatic-speech-recognition", model, onProgress);

        const durationSec = audioData.length / 16000;
        // 29s instead of 30s: transformers.js bug #1358 causes timestamp collapse at exactly 30s
        const chunkLengthS = 29;

        const sw = new Stopwatch();
        logger.debug(`[transcribe] start: ${Math.round(durationSec)}s audio, lang=${language}, model=${model}`);

        onProgress?.({
            phase: "transcribe",
            percent: 0,
            message: `Transcribing ${Math.round(durationSec)}s [${language}]...`,
        });

        // WhisperTextStreamer (v3) fires on_chunk_start/on_chunk_end per timestamp
        // token pair (every few seconds of audio), NOT per audio chunk.
        // Use the timestamp time to calculate real progress against total duration.
        const { WhisperTextStreamer } =
            await importStorePackage<typeof import("@huggingface/transformers")>("@huggingface/transformers");
        let currentChunkText = "";
        let lastProgressUpdate = performance.now();
        let segmentStart = 0;
        let lastTimestamp = 0;
        const PROGRESS_THROTTLE_MS = 300;

        // biome-ignore lint/suspicious/noExplicitAny: pipeline tokenizer type not exposed by @huggingface/transformers
        const streamer = new WhisperTextStreamer(pipe.tokenizer as any, {
            skip_prompt: true,
            skip_special_tokens: true,
            callback_function: (text: string) => {
                currentChunkText += text;

                const now = performance.now();

                if (now - lastProgressUpdate < PROGRESS_THROTTLE_MS) {
                    return;
                }

                lastProgressUpdate = now;
                const pct = Math.min(99, Math.round((lastTimestamp / durationSec) * 100));
                const truncated = currentChunkText.length > 60 ? `...${currentChunkText.slice(-57)}` : currentChunkText;

                onProgress?.({
                    phase: "transcribe",
                    percent: pct,
                    message: `[transcribe ${sw.elapsed()}] [${language}] ${pct}% — ${truncated.trim()}`,
                });
            },
            on_chunk_start: (time: number) => {
                segmentStart = time;
                lastTimestamp = time;
                currentChunkText = "";
            },
            on_chunk_end: (time: number) => {
                lastTimestamp = time;

                if (currentChunkText.trim()) {
                    options?.onSegment?.({
                        text: currentChunkText.trim(),
                        start: segmentStart,
                        end: time,
                    });
                }
            },
        });

        logger.debug(
            `[transcribe] calling pipeline with ${audioData.length} samples, chunk_length=${chunkLengthS}s, stride=5s`
        );
        const pipeStart = Date.now();

        const result = (await pipe(audioData, {
            return_timestamps: true,
            chunk_length_s: chunkLengthS,
            stride_length_s: 5,
            language,
            task: "transcribe",
            streamer,
            // Anti-hallucination params (from openai/whisper-large-v3 model card).
            // Without these, Whisper produces repetitive garbage for non-English languages
            // (e.g. "*vyskává výstře*" repeated 20+ times for Czech input).
            // Configurable via options.thresholds for different audio types (multi-speaker, noisy, etc.)
            condition_on_prev_tokens: options?.thresholds?.conditionOnPrevTokens ?? false,
            compression_ratio_threshold: options?.thresholds?.compressionRatioThreshold ?? 1.8,
            logprob_threshold: options?.thresholds?.logprobThreshold ?? -1.0,
            no_speech_threshold: options?.thresholds?.noSpeechThreshold ?? 0.45,
            no_repeat_ngram_size: options?.thresholds?.noRepeatNgramSize ?? 3,
        })) as {
            text: string;
            chunks?: Array<{ text: string; timestamp: [number, number] }>;
        };

        const pipeDuration = Date.now() - pipeStart;
        logger.debug(
            `[transcribe] pipeline done: ${pipeDuration}ms, total=${sw.elapsed()}, chunks=${result.chunks?.length ?? 0}, text=${result.text.length} chars`
        );

        onProgress?.({ phase: "transcribe", percent: 100, message: `[transcribe ${sw.elapsed()}] complete` });

        const segments = result.chunks?.map((c) => ({
            text: c.text,
            start: c.timestamp[0],
            end: c.timestamp[1],
        }));

        return { text: result.text, language, duration: durationSec, segments };
    }

    /** The speech model names the language: it is loaded anyway and hears it better than the small one of the detector. */
    private async detectLanguage(
        audio: Float32Array,
        options: { model: string; driver?: LanguageDetectorOptions }
    ): Promise<LanguageDetectionResult> {
        if (options.driver) {
            const detector = createLanguageDetector(options.driver);

            try {
                return await detector.detectFromAudio(audio);
            } finally {
                detector.dispose();
            }
        }

        const [best, ...others] = await this.languages(audio, options.model);

        if (best) {
            return { ...best, driver: "speech model", alternatives: [best, ...others].slice(0, 5) };
        }

        this.langDetector ??= createLanguageDetector();
        return this.langDetector.detectFromAudio(audio);
    }

    /**
     * What the speech model itself hears as the language of a sound of 16 kHz (its first 30 seconds), the likeliest
     * first. Empty when the model knows one language only.
     */
    async languages(audio: Float32Array, model: string): Promise<LanguageShare[]> {
        const { model: whisper, processor } = await this.getPipeline("automatic-speech-recognition", model);
        return whisper && processor ? whisperLanguageShares({ model: whisper, processor }, audio) : [];
    }

    async translate(text: string, options: TranslateOptions): Promise<TranslationResult> {
        const from = options.from;
        const to = options.to;

        if (!from && !options.model) {
            throw new Error("Local translation requires --from unless an explicit --model is provided.");
        }

        const model = options.model ?? `Helsinki-NLP/opus-mt-${from}-${to}`;

        let pipe: PipelineInstance;

        try {
            pipe = await this.getPipeline("translation", model);
        } catch (err) {
            const cause = err instanceof Error ? err.message : String(err);
            throw new Error(
                `Failed to load translation model "${model}" for ${from ?? "auto"} → ${to}. ` +
                    `Try an explicit --model option or pivot through English. Cause: ${cause}`
            );
        }

        const result = (await pipe(text)) as Array<{ translation_text: string }>;
        const translatedText = result[0]?.translation_text ?? "";

        return {
            text: translatedText,
            from: from ?? "auto",
            to,
        };
    }

    async summarize(text: string, options?: SummarizeOptions): Promise<SummarizationResult> {
        const model = options?.model ?? "Xenova/distilbart-cnn-6-6";
        const pipe = await this.getPipeline("summarization", model);

        const result = (await pipe(text, {
            ...(options?.maxLength ? { max_length: options.maxLength } : {}),
        })) as Array<{ summary_text: string }>;

        return {
            summary: result[0]?.summary_text ?? "",
            originalLength: text.length,
        };
    }

    async embed(text: string, options?: EmbedOptions): Promise<EmbeddingResult> {
        const model = options?.model ?? "Xenova/multilingual-e5-small";
        const pipe = await this.getPipeline("feature-extraction", model);
        const result = await pipe(text, { pooling: "mean", normalize: true });
        const data = (result as { data: Float32Array }).data;

        if (data.length === 0) {
            throw new Error("embed: model returned empty embedding");
        }

        return { vector: new Float32Array(data), dimensions: data.length };
    }

    async embedBatch(texts: string[], options?: EmbedOptions): Promise<EmbeddingResult[]> {
        if (texts.length === 0) {
            return [];
        }

        const model = options?.model ?? "Xenova/multilingual-e5-small";
        const pipe = await this.getPipeline("feature-extraction", model);

        // transformers.js feature-extraction pipeline accepts string[]
        const result = await pipe(texts, { pooling: "mean", normalize: true });

        // Result shape: { data: Float32Array, dims: [batchSize, hiddenSize] } (with pooling)
        const data = (result as { data: Float32Array; dims: number[] }).data;
        const dims = (result as { data: Float32Array; dims: number[] }).dims;
        const expectedBatch = texts.length;
        const actualBatch = dims.length >= 2 ? dims[0] : 0;

        if (actualBatch !== expectedBatch) {
            throw new Error(
                `embedBatch: expected ${expectedBatch} vectors, got batch dimension ${actualBatch} (dims: [${dims.join(",")}])`
            );
        }

        const hiddenSize = dims[dims.length - 1];
        const results: EmbeddingResult[] = [];

        for (let i = 0; i < texts.length; i++) {
            const offset = i * hiddenSize;
            const vector = new Float32Array(data.buffer, data.byteOffset + offset * 4, hiddenSize);
            results.push({ vector: new Float32Array(vector), dimensions: hiddenSize });
        }

        return results;
    }

    private getPipeline(task: string, model: string, onProgress?: OnProgress): Promise<PipelineInstance> {
        return this.runtime.getPipeline(task, model, onProgress);
    }

    dispose(): void {
        this.runtime.dispose();
        this.langDetector?.dispose();
    }
}
