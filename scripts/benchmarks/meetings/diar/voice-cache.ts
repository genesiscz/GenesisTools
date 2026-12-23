/** The speaker vectors of one audio file, kept beside the benchmark data so a second run embeds nothing. */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { SpeakerEmbedder } from "@genesiscz/utils/ai/local/runtimes/sherpa";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Span } from "./types";

const RATE = 16000;
/**
 * 3: a key is the sample indexes, and the index names its float file. 2 added the model, the audio and the spans with
 * no vector. An older file is not read.
 */
const VERSION = 3;
/** What follows `<cache>.` in the name of one save's float file. */
const FLOATS_SUFFIX = /^[0-9a-f-]{36}\.f32$/;

interface CacheIndex {
    readonly version: number;
    /** `SpeakerEmbedder.model`, which names the model file by its content. */
    readonly model: string;
    readonly audio: { readonly size: number; readonly mtimeMs: number };
    readonly dimension: number;
    /** The float file of the same save, beside the index. */
    readonly floats: string;
    readonly keys: readonly string[];
    /** Per key: false when the model gave no vector (quiet, too short). Its row in the `.f32` file is zeros. */
    readonly available: readonly boolean[];
}

/** Removes the float files of earlier saves, also of a save that stopped before its index. */
function dropOldFloats(cache: string, keep: string): void {
    const base = basename(cache);
    for (const name of readdirSync(dirname(cache))) {
        const earlier =
            name === `${base}.f32` || (name.startsWith(`${base}.`) && FLOATS_SUFFIX.test(name.slice(base.length + 1)));
        if (earlier && name !== keep) {
            rmSync(join(dirname(cache), name), { force: true });
        }
    }
}

/** 16-bit PCM, one channel, 16 kHz: the format of every benchmark file. */
export function readWav(path: string): Float32Array {
    const bytes = readFileSync(path);
    let at = 12;
    let data: { from: number; length: number } | undefined;
    while (at + 8 <= bytes.length) {
        const id = bytes.toString("ascii", at, at + 4);
        const size = bytes.readUInt32LE(at + 4);
        if (id === "fmt ") {
            const format = bytes.readUInt16LE(at + 8);
            const channels = bytes.readUInt16LE(at + 10);
            const rate = bytes.readUInt32LE(at + 12);
            const bits = bytes.readUInt16LE(at + 22);
            if (format !== 1 || channels !== 1 || rate !== RATE || bits !== 16) {
                throw new Error(
                    `${path}: expected 16 kHz mono 16-bit PCM, got ${rate} Hz, ${channels} ch, ${bits} bit`
                );
            }
        }

        if (id === "data") {
            data = { from: at + 8, length: Math.min(size, bytes.length - at - 8) };
            break;
        }

        at += 8 + size + (size % 2);
    }

    if (!data) {
        throw new Error(`${path}: no data chunk`);
    }

    const samples = new Float32Array(data.length >> 1);
    for (let i = 0; i < samples.length; i++) {
        samples[i] = bytes.readInt16LE(data.from + i * 2) / 32768;
    }

    return samples;
}

export class Voices {
    private readonly keys = new Map<string, number>();
    private readonly vectors: number[][] = [];
    private readonly audio: CacheIndex["audio"];
    private samples?: Float32Array;
    private added = 0;

    constructor(
        private readonly input: {
            audio: string;
            /** The path of the cache files without their extension. */
            cache: string;
            embedder: SpeakerEmbedder;
            read?: (path: string) => Float32Array;
        }
    ) {
        const { size, mtimeMs } = statSync(input.audio);
        this.audio = { size, mtimeMs };
        this.restore();
    }

    /** Takes the saved vectors only when this model made them from this audio; anything else is embedded again. */
    private restore(): void {
        const { cache, embedder } = this.input;
        if (!existsSync(`${cache}.json`)) {
            return;
        }

        const index = SafeJSON.parse(readFileSync(`${cache}.json`, "utf8"), { strict: true }) as CacheIndex;
        if (
            index.version !== VERSION ||
            index.model !== embedder.model ||
            index.audio.size !== this.audio.size ||
            index.audio.mtimeMs !== this.audio.mtimeMs
        ) {
            return;
        }

        const file = join(dirname(cache), index.floats);
        if (!existsSync(file)) {
            return;
        }

        const raw = readFileSync(file);
        const { dimension, keys, available } = index;
        if (raw.byteLength !== keys.length * dimension * 4) {
            return;
        }

        const floats = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength >> 2);
        for (const [i, key] of keys.entries()) {
            this.keys.set(key, i);
            this.vectors.push(available[i] ? Array.from(floats.subarray(i * dimension, (i + 1) * dimension)) : []);
        }
    }

    /** Undefined when the span is quiet or too short for the model. */
    vector(span: Span): number[] | undefined {
        // The samples that are embedded, so two spans that cut different audio never share a vector.
        const from = Math.max(0, Math.round(span.start * RATE));
        const end = Math.round(span.end * RATE);
        const key = `${from}-${end}`;
        let at = this.keys.get(key);
        if (at === undefined) {
            this.samples ??= (this.input.read ?? readWav)(this.input.audio);
            const to = Math.min(this.samples.length, end);
            const result =
                to - from >= RATE / 2 ? this.input.embedder.embed(this.samples.subarray(from, to)) : undefined;
            at = this.vectors.length;
            this.vectors.push(result && "embedding" in result ? result.embedding : []);
            this.keys.set(key, at);
            this.added++;
        }

        const vector = this.vectors[at]!;
        return vector.length ? vector : undefined;
    }

    /** Writes the new vectors and lets the decoded audio go: an hour of it is about 230 MB. */
    save(): number {
        this.samples = undefined;
        if (!this.added) {
            return 0;
        }

        const { cache, embedder } = this.input;
        const dimension = this.vectors.find((vector) => vector.length)?.length ?? 0;
        const floats = new Float32Array(this.vectors.length * dimension);
        for (const [i, vector] of this.vectors.entries()) {
            floats.set(vector, i * dimension);
        }

        const floatsName = `${basename(cache)}.${randomUUID()}.f32`;
        const index: CacheIndex = {
            version: VERSION,
            model: embedder.model,
            audio: this.audio,
            dimension,
            floats: floatsName,
            keys: [...this.keys.keys()],
            available: this.vectors.map((vector) => vector.length > 0),
        };
        mkdirSync(dirname(cache), { recursive: true, mode: 0o700 });
        writeFileSync(join(dirname(cache), floatsName), new Uint8Array(floats.buffer), { mode: 0o600 });
        // The rename of the index commits the save: until then the old index still names its own floats.
        writeFileSync(`${cache}.json.tmp`, SafeJSON.stringify(index), { mode: 0o600 });
        renameSync(`${cache}.json.tmp`, `${cache}.json`);
        dropOldFloats(cache, floatsName);
        const added = this.added;
        this.added = 0;
        return added;
    }
}
