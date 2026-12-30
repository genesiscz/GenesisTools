import { existsSync, readFileSync, statSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { formatBytes } from "@genesiscz/utils/format";
import { clipsVoiceModelCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import { SafeJSON } from "@genesiscz/utils/json";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { aiDataDir } from "../../../config/paths";
import type { ArtifactFetcher } from "../../artifacts/sources/url";
import { ArtifactStore } from "../../artifacts/store";

/**
 * Supertonic 3, the full model, through the Supertonic engine of sherpa-onnx. Licence: OpenRAIL-M (the file LICENSE
 * of the download). The maker archived the project, so the files come from the archive at one pinned revision.
 *
 * Nothing here downloads by itself: `speak()` of a model that is not there throws, and only `load()` fetches.
 */

const SOURCE =
    "https://huggingface.co/supertone-oss-archive/supertonic-3/resolve/aafc6e32416a594460b32413efc49d7fe4ce6d46";

export interface SupertonicFile {
    path: string;
    bytes: number;
    sha256: string;
}

export const SUPERTONIC_FILES: readonly SupertonicFile[] = [
    {
        path: "LICENSE",
        bytes: 15_007,
        sha256: "0d944a9110fed9a9602d60e0423a272903e7bd21ab060490774efc77c2275e9f",
    },
    {
        path: "onnx/duration_predictor.onnx",
        bytes: 3_700_147,
        sha256: "c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db",
    },
    {
        path: "onnx/text_encoder.onnx",
        bytes: 36_416_150,
        sha256: "c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff",
    },
    {
        path: "onnx/tts.json",
        bytes: 8_253,
        sha256: "42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09",
    },
    {
        path: "onnx/unicode_indexer.json",
        bytes: 277_676,
        sha256: "9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f",
    },
    {
        path: "onnx/vector_estimator.onnx",
        bytes: 256_534_781,
        sha256: "883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c",
    },
    {
        path: "onnx/vocoder.onnx",
        bytes: 101_424_195,
        sha256: "085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba",
    },
    {
        path: "voice_styles/F1.json",
        bytes: 292_046,
        sha256: "bbdec6ee00231c2c742ad05483df5334cab3b52fda3ba38e6a07059c4563dbc2",
    },
    {
        path: "voice_styles/M1.json",
        bytes: 291_748,
        sha256: "e35604687f5d23694b8e91593a93eec0e4eca6c0b02bb8ed69139ab2ea6b0a5b",
    },
];

export const SUPERTONIC_DOWNLOAD_BYTES = SUPERTONIC_FILES.reduce((sum, { bytes }) => sum + bytes, 0);
/** A woman and a man. The place in this list is the speaker id of the engine. */
export const SUPERTONIC_VOICES = ["F1", "M1"] as const;
export const SUPERTONIC_LANGUAGES = ["cs", "sk", "en"] as const;

const STEPS = 8;
const SPEED = 1.05;
const THREADS = 2;
/** 380 MB on a slow line. The ordinary limit of 30 s of the artifact store would cut the large files. */
const FILE_TIMEOUT_MS = 30 * 60_000;

interface SupertonicTts {
    generateAsync(request: {
        text: string;
        enableExternalBuffer: boolean;
        generationConfig: object;
    }): Promise<{ samples: Float32Array; sampleRate: number }>;
}

/** The part of sherpa-onnx-node that speaks; tests pass a fake. */
export interface SupertonicSherpa {
    OfflineTts: { createAsync(config: object): Promise<SupertonicTts> };
    GenerationConfig: new (options: {
        sid: number;
        speed: number;
        numSteps: number;
        extra: { lang: string };
    }) => object;
}

export interface SupertonicOptions {
    /** The folder of the model. Asked at each use, because a test or a sandbox moves the home. */
    dir?: () => string;
    files?: readonly SupertonicFile[];
    sherpa?: () => SupertonicSherpa;
    fetcher?: ArtifactFetcher;
}

export interface SupertonicModel {
    /** Whether every file is there with its size. The checksum is checked once, by the download. */
    present(): boolean;
    load(input?: {
        signal?: AbortSignal;
        onFile?: (file: SupertonicFile, place: number, of: number) => void;
        /** Bytes that are on this Mac or have arrived, out of all bytes of the model. It moves inside the large file. */
        onBytes?: (done: number, total: number) => void;
    }): Promise<void>;
    speak(input: {
        text: string;
        voice: string;
        language: string;
    }): Promise<{ samples: Float32Array; sampleRate: number }>;
}

const requireLazy = createRequire(import.meta.url);

const styleSchema = (name: string, value: unknown): { dims: number[]; data: number[] } => {
    const style = value as { dims?: unknown; data?: unknown } | undefined;
    const data = Array.isArray(style?.data) ? style.data.flat(Number.POSITIVE_INFINITY) : [];

    if (!Array.isArray(style?.dims) || style.dims.length !== 3 || data.length === 0) {
        throw new Error(`The voice style ${name} of Supertonic has no dims and data`);
    }

    return { dims: style.dims.map(Number), data: data.map(Number) };
};

const bytesOf = (array: Int32Array | BigInt64Array | Float32Array): Uint8Array =>
    new Uint8Array(array.buffer, array.byteOffset, array.byteLength);

/**
 * sherpa wants two files that the model repository does not have: the character index as int32 values, and the voice
 * styles as two int64 triples of sizes followed by their float32 values. Each is written whole or not at all.
 */
function convert(dir: string, voices: readonly string[]): { indexer: string; styles: string } {
    const indexer = join(dir, "unicode_indexer.bin");
    const styles = join(dir, "voice.bin");
    const json = (path: string): unknown => SafeJSON.parse(readFileSync(join(dir, path), "utf8"), { strict: true });

    if (!existsSync(indexer)) {
        atomicWriteFileSync(indexer, bytesOf(Int32Array.from(json("onnx/unicode_indexer.json") as number[])));
    }

    if (!existsSync(styles)) {
        const rows = voices.map((voice) => json(`voice_styles/${voice}.json`) as Record<string, unknown>);
        const kinds = ["style_ttl", "style_dp"].map((kind) => rows.map((row) => styleSchema(kind, row[kind])));
        const sizes = kinds.map(([first]) =>
            bytesOf(BigInt64Array.from([voices.length, first!.dims[1]!, first!.dims[2]!], (size) => BigInt(size)))
        );
        const values = kinds.map((kind) => bytesOf(Float32Array.from(kind.flatMap(({ data }) => data))));
        atomicWriteFileSync(styles, Buffer.concat([...sizes, ...values]));
    }

    return { indexer, styles };
}

export function createSupertonic(options: SupertonicOptions = {}): SupertonicModel {
    const dirOf = options.dir ?? (() => aiDataDir("local-models", "supertonic-3"));
    const files = options.files ?? SUPERTONIC_FILES;
    const sherpaOf = options.sherpa ?? (() => requireLazy("sherpa-onnx-node") as SupertonicSherpa);
    let engine: Promise<SupertonicTts> | undefined;

    const present = (): boolean => {
        const dir = dirOf();
        return files.every(({ path, bytes }) => statSync(join(dir, path), { throwIfNoEntry: false })?.size === bytes);
    };

    const start = (): Promise<SupertonicTts> => {
        const dir = dirOf();
        const onnx = (name: string) => join(dir, "onnx", name);
        const { indexer, styles } = convert(dir, SUPERTONIC_VOICES);
        return sherpaOf().OfflineTts.createAsync({
            model: {
                supertonic: {
                    durationPredictor: onnx("duration_predictor.onnx"),
                    textEncoder: onnx("text_encoder.onnx"),
                    vectorEstimator: onnx("vector_estimator.onnx"),
                    vocoder: onnx("vocoder.onnx"),
                    ttsJson: onnx("tts.json"),
                    unicodeIndexer: indexer,
                    voiceStyle: styles,
                },
                debug: false,
                numThreads: THREADS,
                provider: "cpu",
            },
            maxNumSentences: 1,
        });
    };

    return {
        present,

        async load({ signal, onFile, onBytes }: Parameters<SupertonicModel["load"]>[0] = {}) {
            const total = files.reduce((sum, { bytes }) => sum + bytes, 0);
            let done = 0;
            const ask: ArtifactFetcher =
                options.fetcher ??
                ((url) => {
                    const limit = AbortSignal.timeout(FILE_TIMEOUT_MS);
                    return fetch(url, { signal: signal ? AbortSignal.any([signal, limit]) : limit });
                });
            const fetcher: ArtifactFetcher = async (url) => {
                const answer = await ask(url);

                if (!onBytes || !(answer instanceof Response) || !answer.body) {
                    return answer;
                }

                let arrived = 0;
                const counted = new TransformStream<Uint8Array, Uint8Array>({
                    transform(chunk, controller) {
                        arrived += chunk.byteLength;
                        onBytes(Math.min(total, done + arrived), total);
                        controller.enqueue(chunk);
                    },
                });
                return new Response(answer.body.pipeThrough(counted), {
                    status: answer.status,
                    headers: answer.headers,
                });
            };
            const dir = dirOf();
            const store = new ArtifactStore({ root: dir, fetcher });

            for (const [place, file] of files.entries()) {
                signal?.throwIfAborted();
                onFile?.(file, place, files.length);
                const path = join(dir, file.path);
                const size = statSync(path, { throwIfNoEntry: false })?.size;

                // The store keeps any file that is there, so a cut one has to go first.
                if (size !== undefined && size !== file.bytes) {
                    await unlink(path);
                }

                await store.ensure([
                    { source: "url", locator: `${SOURCE}/${file.path}`, file: path, sha256: file.sha256 },
                ]);
                done += file.bytes;
                onBytes?.(done, total);
            }
        },

        async speak({ text, voice, language }) {
            const voices: readonly string[] = SUPERTONIC_VOICES;
            const sid = voices.indexOf(voice);

            if (sid < 0) {
                throw new Error(`Supertonic has no voice ${voice}. It has ${SUPERTONIC_VOICES.join(" and ")}.`);
            }

            if (!SUPERTONIC_LANGUAGES.some((code) => code === language)) {
                throw new Error(`Supertonic speaks ${SUPERTONIC_LANGUAGES.join(", ")} here, not ${language}.`);
            }

            if (!present()) {
                const size = formatBytes(files.reduce((sum, { bytes }) => sum + bytes, 0));
                throw new Error(
                    `The voice model Supertonic 3 is not on this Mac yet. It is ${size}. Load it with: ${clipsVoiceModelCommand()}`
                );
            }

            engine ??= start().catch((error) => {
                engine = undefined;
                throw error;
            });
            const tts = await engine;
            const { GenerationConfig } = sherpaOf();
            const { samples, sampleRate } = await tts.generateAsync({
                text,
                enableExternalBuffer: false,
                generationConfig: new GenerationConfig({
                    sid,
                    speed: SPEED,
                    numSteps: STEPS,
                    extra: { lang: language },
                }),
            });
            return { samples, sampleRate };
        },
    };
}

/** One for the process, so the model is loaded once. */
export const supertonic = createSupertonic();
