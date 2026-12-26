import { toFloat32Audio } from "@genesiscz/utils/audio/converter";
import { importStorePackage } from "@genesiscz/utils/package-store";
import { ensureHuggingFaceTransformers } from "./ensure-hf";

// ============================================
// Types
// ============================================

export interface LanguageDetectionResult {
    /** ISO 639-1 code (e.g. "cs", "en", "de") or ISO 639-3 for MMS (e.g. "ces") */
    language: string;
    /** 0–1 confidence score */
    confidence: number;
    /** Which driver produced this result */
    driver: string;
    /** Top-k alternative languages with probabilities (if available from the driver) */
    alternatives?: Array<{ language: string; confidence: number }>;
}

export interface LanguageDetectionDriver {
    readonly name: string;
    detectFromAudio(audio: Float32Array): Promise<LanguageDetectionResult>;
    isAvailable(): Promise<boolean>;
    dispose?(): void;
}

export interface TextLanguageDetectionDriver {
    readonly name: string;
    detectFromText(text: string): Promise<LanguageDetectionResult>;
    isAvailable(): Promise<boolean>;
}

// ============================================
// LanguageDetector
// ============================================

export class LanguageDetector {
    private audioDrivers: LanguageDetectionDriver[] = [];
    private textDrivers: TextLanguageDetectionDriver[] = [];

    registerAudioDriver(driver: LanguageDetectionDriver): this {
        this.audioDrivers.push(driver);
        return this;
    }

    registerTextDriver(driver: TextLanguageDetectionDriver): this {
        this.textDrivers.push(driver);
        return this;
    }

    async detectFromAudio(input: Buffer | Float32Array): Promise<LanguageDetectionResult> {
        const audio = input instanceof Float32Array ? input : await toFloat32Audio(input);

        for (const driver of this.audioDrivers) {
            if (!(await driver.isAvailable())) {
                continue;
            }

            try {
                return await driver.detectFromAudio(audio);
            } catch {
                // Try next driver
            }
        }

        return { language: "en", confidence: 0, driver: "fallback" };
    }

    async detectFromText(text: string): Promise<LanguageDetectionResult> {
        for (const driver of this.textDrivers) {
            if (!(await driver.isAvailable())) {
                continue;
            }

            try {
                return await driver.detectFromText(text);
            } catch {
                // Try next driver
            }
        }

        return { language: "en", confidence: 0, driver: "fallback" };
    }

    dispose(): void {
        for (const driver of this.audioDrivers) {
            driver.dispose?.();
        }
    }
}

// ============================================
// Drivers
// ============================================

/** A language and how probable the model finds it; the shares of all languages add up to 1. */
export type LanguageShare = NonNullable<LanguageDetectionResult["alternatives"]>[number];

/** The parts of a loaded Whisper that name the language of a sound. */
export interface LoadedWhisper {
    model: {
        (inputs: Record<string, unknown>): Promise<{ logits: { data: ArrayLike<number> } }>;
        generation_config: { decoder_start_token_id?: number; lang_to_id?: Record<string, number> };
    };
    processor: (audio: Float32Array) => Promise<Record<string, unknown>>;
}

/** The languages by share, the likeliest first. `logits` are the scores of the first token after the start token. */
export function languageShares(logits: ArrayLike<number>, langToId: Record<string, number>): LanguageShare[] {
    const scores = Object.entries(langToId).flatMap(([token, id]) =>
        id < logits.length ? [{ language: token.replace(/<\||\|>/g, ""), score: Number(logits[id]) }] : []
    );
    const most = Math.max(...scores.map(({ score }) => score));
    const weights = scores.map(({ language, score }) => ({ language, weight: Math.exp(score - most) }));
    const sum = weights.reduce((total, { weight }) => total + weight, 0);
    return weights
        .map(({ language, weight }) => ({ language, confidence: weight / sum }))
        .sort((a, b) => b.confidence - a.confidence);
}

/**
 * What Whisper itself hears as the language of a sound (its first 30 seconds): one step of the decoder. Empty for a
 * model that knows one language only.
 */
export async function whisperLanguageShares(
    { model, processor }: LoadedWhisper,
    audio: Float32Array
): Promise<LanguageShare[]> {
    const { decoder_start_token_id: start, lang_to_id: langToId } = model.generation_config;

    if (start === undefined || !langToId) {
        return [];
    }

    const { Tensor } =
        await importStorePackage<typeof import("@huggingface/transformers")>("@huggingface/transformers");
    const inputs = await processor(audio.length > WHISPER_SAMPLES ? audio.slice(0, WHISPER_SAMPLES) : audio);
    const { logits } = await model({
        ...inputs,
        decoder_input_ids: new Tensor("int64", BigInt64Array.from([BigInt(start)]), [1, 1]),
    });
    return languageShares(logits.data, langToId);
}

/** Whisper reads 30 seconds at 16 kHz. */
const WHISPER_SAMPLES = 480_000;

/**
 * Whisper's own language step on a small model of its own: no extra download if using whisper-small.
 * For faster detection, use whisper-tiny (8.6 MB encoder).
 */
export class WhisperLanguageDriver implements LanguageDetectionDriver {
    readonly name = "whisper";
    private model: string;
    private loaded: LoadedWhisper | null = null;

    constructor(model = "onnx-community/whisper-tiny") {
        this.model = model;
    }

    async isAvailable(): Promise<boolean> {
        return true;
    }

    async detectFromAudio(audio: Float32Array): Promise<LanguageDetectionResult> {
        this.loaded ??= await this.load();
        const alternatives = (await whisperLanguageShares(this.loaded, audio)).slice(0, 5);
        const [best] = alternatives;
        return best
            ? { language: best.language, confidence: best.confidence, driver: this.name, alternatives }
            : { language: "en", confidence: 0.5, driver: this.name };
    }

    private async load(): Promise<LoadedWhisper> {
        const installed = await ensureHuggingFaceTransformers();

        if (!installed) {
            throw new Error("HuggingFace Transformers not available — install was declined or failed");
        }

        const { AutoProcessor, WhisperForConditionalGeneration } =
            await importStorePackage<typeof import("@huggingface/transformers")>("@huggingface/transformers");
        const processor = await AutoProcessor.from_pretrained(this.model);
        const model = await WhisperForConditionalGeneration.from_pretrained(this.model, { dtype: "q4" });
        return { model, processor } as unknown as LoadedWhisper;
    }

    dispose(): void {
        this.loaded = null;
    }
}

/**
 * MMS-LID: Facebook's Massively Multilingual Speech Language Identification.
 * 126 languages, high accuracy. Uses ISO 639-3 codes (ces, deu, eng, slk).
 * Warning: ~580 MB model download.
 */
export class MmsLidDriver implements LanguageDetectionDriver {
    readonly name = "mms-lid";
    private model: string;
    private pipeline:
        | ((audio: Float32Array, opts?: Record<string, unknown>) => Promise<Array<{ label: string; score: number }>>)
        | null = null;

    constructor(model = "Xenova/mms-lid-126") {
        this.model = model;
    }

    async isAvailable(): Promise<boolean> {
        return true;
    }

    async detectFromAudio(audio: Float32Array): Promise<LanguageDetectionResult> {
        await this.ensureLoaded();

        // Use first 10s for speed
        const clip = audio.length > 160_000 ? audio.slice(0, 160_000) : audio;
        const results = await this.pipeline!(clip, { topk: 1 });

        if (results.length > 0) {
            return {
                language: iso3toIso1(results[0].label),
                confidence: results[0].score,
                driver: this.name,
            };
        }

        return { language: "en", confidence: 0, driver: this.name };
    }

    /**
     * TODO(phase6): this is the one language-detection driver that could share
     * `TransformersJsRuntime.getPipeline`, and it still does not. Two behavior
     * deltas block a straight swap: the runtime hardcodes `dtype: "q4"` for
     * every non-ASR task (this wants fp32), and it always passes an explicit
     * `device`, where this call passes none. Moving it needs a dtype/device
     * override on the runtime plus a measurement that q4 LID is as accurate —
     * a behavior change, not a restructure. `WhisperLanguageDriver` above is
     * further away still: it loads an AutoProcessor + model pair via
     * `from_pretrained`, never `pipeline()`.
     */
    private async ensureLoaded(): Promise<void> {
        if (this.pipeline) {
            return;
        }

        const installed = await ensureHuggingFaceTransformers();

        if (!installed) {
            throw new Error("HuggingFace Transformers not available — install was declined or failed");
        }

        const { pipeline } =
            await importStorePackage<typeof import("@huggingface/transformers")>("@huggingface/transformers");
        this.pipeline = (await pipeline("audio-classification", this.model, {
            dtype: "fp32",
        })) as unknown as typeof this.pipeline;
    }

    dispose(): void {
        this.pipeline = null;
    }
}

/**
 * Hybrid: transcribe a short clip with a candidate language,
 * then verify with text-based language detection.
 * Requires a transcribe function and a text detection driver.
 */
export class HybridDriver implements LanguageDetectionDriver {
    readonly name = "hybrid";
    private candidateLanguages: string[];
    private transcribeFn: (audio: Float32Array, lang: string) => Promise<string>;
    private textDetector: TextLanguageDetectionDriver;

    constructor(opts: {
        candidates: string[];
        transcribe: (audio: Float32Array, lang: string) => Promise<string>;
        textDetector: TextLanguageDetectionDriver;
    }) {
        this.candidateLanguages = opts.candidates;
        this.transcribeFn = opts.transcribe;
        this.textDetector = opts.textDetector;
    }

    async isAvailable(): Promise<boolean> {
        return this.textDetector.isAvailable();
    }

    async detectFromAudio(audio: Float32Array): Promise<LanguageDetectionResult> {
        // Use first 5s
        const clip = audio.length > 80_000 ? audio.slice(0, 80_000) : audio;

        let best: LanguageDetectionResult = { language: "en", confidence: 0, driver: this.name };

        for (const lang of this.candidateLanguages) {
            try {
                const text = await this.transcribeFn(clip, lang);

                // Skip garbage output
                if (text.includes("(speaking") || text.length < 10) {
                    continue;
                }

                const detected = await this.textDetector.detectFromText(text);

                // Language of transcription matches the candidate → strong signal
                if (detected.language === lang && detected.confidence > best.confidence) {
                    best = { language: lang, confidence: detected.confidence, driver: this.name };
                }
            } catch {
                // Try next candidate
            }
        }

        return best;
    }
}

/**
 * DarwinKit NLLanguageRecognizer: text-based language detection via macOS native API.
 */
export class DarwinKitTextDriver implements TextLanguageDetectionDriver {
    readonly name = "darwinkit";

    async isAvailable(): Promise<boolean> {
        // Cheap, no-spawn availability check. The real DarwinKit handle is
        // created lazily in detectFromText() via getDarwinKit(). Spawning a
        // child here used to leak a darwinkit serve process every time the
        // provider registry probed for available drivers — a common path
        // for short-lived CLIs that never reached an actual detection call.
        return process.platform === "darwin";
    }

    async detectFromText(text: string): Promise<LanguageDetectionResult> {
        const { detectLanguage } = await import("@genesiscz/utils/macos/nlp");
        const result = await detectLanguage(text);
        return { language: result.language, confidence: result.confidence, driver: this.name };
    }
}

// ============================================
// Factory
// ============================================

export interface LanguageDetectorOptions {
    /** Audio drivers in priority order. Default: ["whisper"] */
    audioDrivers?: Array<"whisper" | "mms-lid" | LanguageDetectionDriver>;
    /** Text drivers in priority order. Default: ["darwinkit"] */
    textDrivers?: Array<"darwinkit" | TextLanguageDetectionDriver>;
    /** Whisper model for detection. Default: "onnx-community/whisper-tiny" */
    whisperModel?: string;
    /** MMS-LID model. Default: "Xenova/mms-lid-126" */
    mmsModel?: string;
}

/**
 * Create a pre-configured LanguageDetector with all available drivers.
 * Audio drivers: whisper-tiny (default)
 * Text drivers: darwinkit (default)
 */
export function createLanguageDetector(options?: LanguageDetectorOptions): LanguageDetector {
    const detector = new LanguageDetector();

    const audioDriverNames = options?.audioDrivers ?? ["whisper"];
    const textDriverNames = options?.textDrivers ?? ["darwinkit"];
    const whisperModel = options?.whisperModel ?? "onnx-community/whisper-tiny";
    const mmsModel = options?.mmsModel ?? "Xenova/mms-lid-126";

    for (const driver of audioDriverNames) {
        if (typeof driver === "string") {
            switch (driver) {
                case "whisper":
                    detector.registerAudioDriver(new WhisperLanguageDriver(whisperModel));
                    break;
                case "mms-lid":
                    detector.registerAudioDriver(new MmsLidDriver(mmsModel));
                    break;
            }
        } else {
            detector.registerAudioDriver(driver);
        }
    }

    for (const driver of textDriverNames) {
        if (typeof driver === "string") {
            switch (driver) {
                case "darwinkit":
                    detector.registerTextDriver(new DarwinKitTextDriver());
                    break;
            }
        } else {
            detector.registerTextDriver(driver);
        }
    }

    return detector;
}

// ============================================
// ISO 639-3 → ISO 639-1 mapping (common languages)
// ============================================

const ISO3_TO_ISO1: Record<string, string> = {
    ces: "cs",
    slk: "sk",
    deu: "de",
    eng: "en",
    fra: "fr",
    spa: "es",
    ita: "it",
    pol: "pl",
    por: "pt",
    nld: "nl",
    rus: "ru",
    ukr: "uk",
    hun: "hu",
    ron: "ro",
    bul: "bg",
    hrv: "hr",
    srp: "sr",
    slv: "sl",
    tur: "tr",
    ara: "ar",
    zho: "zh",
    jpn: "ja",
    kor: "ko",
    hin: "hi",
    vie: "vi",
    tha: "th",
    ind: "id",
    swe: "sv",
    nor: "no",
    dan: "da",
    fin: "fi",
    ell: "el",
    heb: "he",
    kat: "ka",
    lit: "lt",
    lav: "lv",
    est: "et",
};

function iso3toIso1(code: string): string {
    return ISO3_TO_ISO1[code] ?? code;
}
