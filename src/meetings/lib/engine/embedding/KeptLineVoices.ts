import { join } from "node:path";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { z } from "zod";
import { unitOf } from "../identity/GroupNaming";
import type { PhysicalAddress } from "../signal/VerifiedPcm";
import type { VoiceWindowEncoder } from "./encode";

const { log } = logger.scoped("meetings-kept-line-voices");

/** In a meeting's folder: the voice of each line's own sound, beside the voices of the whole recording. */
export const KEPT_LINE_VOICES_FILE = "line-voices.json";

const VERSION = 1;
/** Two channels of a few recordings. The oldest goes first. */
const MAX_TRACKS = 16;
const SAVE_LOCK_MS = 30_000;
/** One byte per number of a vector. A cosine changes by less than 0.001. */
const LEVELS = 127;
/** A line that the model gives no voice: too quiet or too short. */
const NO_VOICE = "";

const trackSchema = z.strictObject({
    key: z.string(),
    /** By the line's samples, `from-to`. */
    voices: z.record(z.string(), z.string()),
});
const fileSchema = z.strictObject({ version: z.literal(VERSION), tracks: z.array(trackSchema) });

function pack(vector: readonly number[]): string {
    const most = Math.max(...vector.map(Math.abs));
    return most > 0
        ? Buffer.from(Int8Array.from(vector, (value) => Math.round((value / most) * LEVELS)).buffer).toString("base64")
        : NO_VOICE;
}

function unpack(packed: string): number[] | undefined {
    const bytes = Buffer.from(packed, "base64");
    return unitOf(Array.from(new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)));
}

/** The voices of the lines of one track: the kept ones, and the ones that this run measured. */
export interface LineVoiceTrack {
    /** The voice of a span of the track, measured when it is not kept. */
    voice(span: { fromSample: number; toSample: number }, samples: () => Float32Array): Promise<number[] | undefined>;
    /** Writes what this run measured. Never fails the run. */
    save(): Promise<void>;
}

/**
 * The voice of every line's own sound, kept so that a later run of the meeting (an answer, new seats, `finish`) does not
 * measure it again: about 60 ms of one core per line. It is a cache like `KeptDetections`: a changed sound or model is a
 * miss, and so is a damaged file. No name is ever in it.
 */
export class KeptLineVoices {
    constructor(readonly file: string) {}

    static of(meetingFolder: string): KeptLineVoices {
        return new KeptLineVoices(join(meetingFolder, "evidence", KEPT_LINE_VOICES_FILE));
    }

    async open(address: PhysicalAddress, encoder: VoiceWindowEncoder, signal?: AbortSignal): Promise<LineVoiceTrack> {
        const key = sha256Json(["kept-line-voices/1", encoder.id, encoder.model, address]);
        const known = new Map(Object.entries((await this.tracks()).find((track) => track.key === key)?.voices ?? {}));
        const used = new Map<string, string>();
        let measured = 0;

        return {
            voice: async (span, samples) => {
                const at = `${span.fromSample}-${span.toSample}`;
                let packed = known.get(at) ?? used.get(at);
                // A damaged value decodes to no vector: it is a miss, not a line without a voice.
                if (packed === undefined || (packed !== NO_VOICE && !unpack(packed))) {
                    // The model holds the thread for up to 0.1 s, so everything else of the process runs between two lines.
                    await new Promise((resolve) => setImmediate(resolve));
                    signal?.throwIfAborted();
                    const encoded = await encoder.embed({ samples: samples(), ...(signal ? { signal } : {}) });
                    if (encoded.kind === "failed") {
                        return undefined;
                    }

                    packed = encoded.kind === "ok" ? pack(encoded.embedding) : NO_VOICE;
                    measured++;
                }

                used.set(at, packed);
                return packed === NO_VOICE ? undefined : unpack(packed);
            },
            save: () => (measured || used.size < known.size ? this.keep(key, used) : Promise.resolve()),
        };
    }

    private async keep(key: string, voices: ReadonlyMap<string, string>): Promise<void> {
        try {
            await withFileLock(
                `${this.file}.lock`,
                async () => {
                    const others = (await this.tracks()).filter((track) => track.key !== key);
                    const tracks = [...others, { key, voices: Object.fromEntries(voices) }].slice(-MAX_TRACKS);
                    atomicWriteFileSync(this.file, SafeJSON.stringify({ version: VERSION, tracks }), { mode: 0o600 });
                },
                SAVE_LOCK_MS
            );
        } catch (error) {
            log.warn(
                { error, file: this.file },
                "the voices of the lines could not be kept; the next run measures again"
            );
        }
    }

    private async tracks(): Promise<z.infer<typeof trackSchema>[]> {
        const file = Bun.file(this.file);
        if (!(await file.exists())) {
            return [];
        }

        try {
            return fileSchema.parse(SafeJSON.parse(await file.text(), { strict: true })).tracks;
        } catch (error) {
            log.warn(
                { error, file: this.file },
                "the kept voices of the lines are unreadable, so the run measures again"
            );
            return [];
        }
    }
}
