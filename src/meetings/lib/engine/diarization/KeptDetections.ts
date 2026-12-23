import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { packageStoreDir } from "@genesiscz/utils/package-store";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { z } from "zod";
import type { Seat } from "../../sound";
import type { PhysicalAddress } from "../signal/VerifiedPcm";
import type { Detection, TurnVoice } from "./Diarizer";
import { globalLocalVoices, globalRule } from "./GlobalVoices";
import { detectionSchema } from "./RecordingCapture";
import { recordingGrid } from "./RecordingTurns";
import type { AnonymousTurn } from "./turns";
import { voicePartsRule } from "./VoiceParts";

const { log } = logger.scoped("meetings-kept-detections");

/** In a meeting's folder: anonymous turns and voice vectors, beside the vectors of its lines (`voice-lines.json`). */
export const KEPT_DETECTIONS_FILE = "voice-turns.json";
/** Beside it: the voices after `sortVoices`, of the recordings where it changed something. */
export const SORTED_VOICES_FILE = "sorted-voices.json";
/** Every detector gets the sound at this rate (`native-protocol.ts`). */
const SAMPLE_RATE = 16_000;

/** The answer of a detector that may only look a recording up (`TurnRequest.heardOnly`) and does not find it. */
export const NOT_HEARD = "not heard yet";

/** Two channels of a few recordings under a few seat plans. The oldest goes first. */
const MAX_ROWS = 32;
const SAVE_LOCK_MS = 30_000;
const VERSION = 1;

const emptySchema = z.strictObject({
    kind: z.literal("empty"),
    reason: z.enum(["silence", "none-observed"]),
    turns: z.tuple([]),
    pcmDigest: z.string(),
});
const rowSchema = z.strictObject({
    key: z.string(),
    /** Over the key, the value and the seat: a file that somebody edited is a miss. */
    digest: z.string(),
    value: z.discriminatedUnion("kind", [detectionSchema, emptySchema]),
    /** The side the recording was heard on. Absent in a row of before; the next run of the meeting adds it. */
    seat: z.enum(["mic", "call"]).optional(),
    /** Grows with every run that used the row, so the newest one of a recording is known. Absent: before any count. */
    used: z.number().int().positive().optional(),
});
const fileSchema = z.strictObject({ version: z.literal(VERSION), rows: z.array(rowSchema) });
type Row = z.infer<typeof rowSchema>;
/** A detection with its turns sorted into other voices. `of` is the digest of the detection it was made from. */
const sortedSchema = z.strictObject({
    of: z.string(),
    rule: z.string(),
    /** Over the rest of the row, as in a detection. A row without it is from before, and a miss. */
    digest: z.string().optional(),
    turns: detectionSchema.shape.turns,
    voices: detectionSchema.shape.voices.unwrap(),
});
const sortedFileSchema = z.strictObject({ version: z.literal(VERSION), rows: z.array(sortedSchema) });
type SortedVoices = z.infer<typeof sortedSchema>;

const sortedOf = (pcmDigest: string, turns: readonly AnonymousTurn[], encoder: string | undefined) =>
    sha256Json([
        pcmDigest,
        turns.map(({ fromSample, toSample, group }) => [fromSample, toSample, group]),
        // Vectors of one encoder say nothing under another.
        encoder ?? null,
    ]);

const rowDigest = ({ key, value, seat, used }: Omit<Row, "digest">) =>
    sha256Json([key, value, ...(seat ? [seat] : []), ...(used ? [used] : [])]);
const usedOf = (row: Row) => row.used ?? 0;
const intact = (row: Row) => row.digest === rowDigest(row);
const sortedDigest = ({ of, rule, turns, voices }: SortedVoices) => sha256Json([of, rule, turns, voices]);

/** Everything a detection depends on, except the runtime's version, which is read here. */
export interface DetectionKey {
    readonly address: PhysicalAddress;
    readonly backend: string;
    readonly segmentationDigest: string;
    readonly embeddingDigest: string;
    readonly maxVoices?: number;
    /** Kept beside the detection, not part of its identity: the same sound is found under either side. */
    readonly seat?: Seat;
}

/** The anonymous voices of one recording and when each one speaks, with the digest of the model of their vectors. */
export interface KeptVoices {
    readonly encoder: string;
    /** The side the recording was heard on; unknown for a detection kept before this was written. */
    readonly seat?: Seat;
    readonly turns: ReadonlyArray<{ readonly group: string; readonly fromSec: number; readonly toSec: number }>;
    readonly voices: ReadonlyArray<{
        readonly group: string;
        readonly vector: readonly number[];
        readonly seconds: number;
    }>;
}

/** What a diarizer asks before it works, and tells after. */
export interface DetectionMemory {
    find(key: DetectionKey): Promise<Detection | undefined>;
    keep(key: DetectionKey, found: Detection): Promise<void>;
}

/** The versions of the packages that hear the voices, or nothing when one is not installed. */
function runtimeVersions(): string[] | undefined {
    const local = createRequire(import.meta.url);
    try {
        return [
            "sherpa-onnx-node/package.json",
            join(packageStoreDir(), "node_modules/onnxruntime-node/package.json"),
        ].map((file) => z.object({ version: z.string() }).parse(local(file)).version);
    } catch (error) {
        log.debug({ error }, "no detection is kept without the versions of its runtime");
        return undefined;
    }
}

/**
 * What the detector found in a meeting's recordings, kept so that a later run (`finish` after the engine's own run, a new
 * answer, new seats) does not listen to the same sound again. That was 90 % of a run's time. It is a cache: a changed
 * sound, model, runtime, grouping rule or number of possible voices is a miss, and so is a damaged file. No name is ever
 * in it, because answers change names.
 */
export class KeptDetections implements DetectionMemory {
    constructor(
        readonly file: string,
        private readonly versions: () => string[] | undefined = runtimeVersions
    ) {}

    static of(meetingFolder: string): KeptDetections {
        return new KeptDetections(join(meetingFolder, "evidence", KEPT_DETECTIONS_FILE));
    }

    exists(): boolean {
        return existsSync(this.file);
    }

    async find(key: DetectionKey): Promise<Detection | undefined> {
        const id = this.id(key);
        const rows = id ? await this.rows() : [];
        const row = rows.find((one) => one.key === id);
        if (!row || !intact(row) || row.value.pcmDigest !== key.address.pcmDigest) {
            return undefined;
        }

        // A hit is a use: `heard` takes the detection of a recording that a run used last.
        const behind = rows.some(
            (one) => one.key !== row.key && one.value.pcmDigest === row.value.pcmDigest && usedOf(one) >= usedOf(row)
        );
        if (behind || (key.seat && row.seat !== key.seat)) {
            await this.write(row.key, row.value, key.seat ?? row.seat);
        }

        return row.value;
    }

    /**
     * The voices of each recording as the newest run heard them, for a comparison that needs no sound. A recording that
     * the present rules or runtimes would hear again is left out, because a run on the kept voices finds nothing there.
     */
    async heard(): Promise<KeptVoices[]> {
        const rules = { recordingGrid, globalRule, globalLocalVoices };
        const versions = this.versions();
        const recordings = new Map<string, KeptVoices>();
        const sorted = new Map((await this.sortedRows()).map((row) => [row.of, row]));
        for (const row of (await this.rows()).toSorted((a, b) => usedOf(a) - usedOf(b))) {
            if (!intact(row)) {
                continue;
            }

            const { value, seat } = row;
            const { runtime } = value.kind === "ok" ? value : {};
            const { voices = [], turns = [] } =
                value.kind === "ok"
                    ? (sorted.get(sortedOf(value.pcmDigest, value.turns, runtime?.embeddingDigest)) ?? value)
                    : {};
            const {
                recordingGrid: grid,
                globalRule: rule,
                globalLocalVoices: local,
                frameRuntime,
            } = runtime?.settings ?? {};
            if (
                runtime &&
                isDeepStrictEqual([runtime.version, frameRuntime], versions) &&
                sha256Json({ recordingGrid: grid, globalRule: rule, globalLocalVoices: local }) === sha256Json(rules)
            ) {
                recordings.set(value.pcmDigest, {
                    encoder: runtime.embeddingDigest,
                    ...(seat ? { seat } : {}),
                    voices,
                    turns: turns.map(({ group, fromSample, toSample }) => ({
                        group,
                        fromSec: fromSample / SAMPLE_RATE,
                        toSec: toSample / SAMPLE_RATE,
                    })),
                });
            } else {
                recordings.delete(value.pcmDigest);
            }
        }

        return [...recordings.values()];
    }

    /** Never fails the run: a detection that could not be kept is measured again next time. */
    async keep(key: DetectionKey, found: Detection): Promise<void> {
        const id = this.id(key);
        if (!id || (found.kind !== "ok" && found.kind !== "empty")) {
            return;
        }

        try {
            const { child: _child, clippedEnds: _clipped, ...rest } = found;
            const value = rowSchema.shape.value.parse(
                rest.kind === "ok"
                    ? rest
                    : { kind: rest.kind, reason: rest.reason, turns: [], pcmDigest: rest.pcmDigest }
            );
            await this.write(id, value, key.seat);
        } catch (error) {
            log.warn({ error, file: this.file }, "the found voices could not be kept; the next run listens again");
        }
    }

    /** Never fails the run, like `keep`. */
    private async write(key: string, value: Row["value"], seat: Seat | undefined): Promise<void> {
        try {
            await withFileLock(
                `${this.file}.lock`,
                async () => {
                    const known = await this.rows();
                    const used = Math.max(0, ...known.map(usedOf)) + 1;
                    const row: Row = {
                        key,
                        value,
                        ...(seat ? { seat } : {}),
                        used,
                        digest: rowDigest({ key, value, seat, used }),
                    };
                    const rows = [...known.filter((one) => one.key !== key), row].slice(-MAX_ROWS);
                    atomicWriteFileSync(this.file, SafeJSON.stringify({ version: VERSION, rows }), { mode: 0o600 });
                },
                SAVE_LOCK_MS
            );
        } catch (error) {
            log.warn({ error, file: this.file }, "the found voices could not be kept; the next run listens again");
        }
    }

    /**
     * Keeps the voices of a recording after `sortVoices`, or forgets them when it changed nothing, so that a comparison
     * between meetings (`heard`) reads the voices that the meeting itself was named with.
     */
    async keepSorted(
        from: { pcmDigest: string; turns: readonly AnonymousTurn[]; encoder: string | undefined },
        sorted: { turns: readonly AnonymousTurn[]; voices: readonly TurnVoice[] } | undefined
    ): Promise<void> {
        const of = sortedOf(from.pcmDigest, from.turns, from.encoder);
        try {
            const plain = sorted && sortedSchema.parse({ of, rule: sha256Json(voicePartsRule), ...sorted });
            const row = plain && { ...plain, digest: sortedDigest(plain) };
            const known = (await this.sortedRows()).find((one) => one.of === of);
            if (isDeepStrictEqual(known, row)) {
                return;
            }

            await withFileLock(
                `${this.sortedFile}.lock`,
                async () => {
                    const others = (await this.sortedRows()).filter((one) => one.of !== of);
                    const rows = [...others, ...(row ? [row] : [])].slice(-MAX_ROWS);
                    atomicWriteFileSync(this.sortedFile, SafeJSON.stringify({ version: VERSION, rows }), {
                        mode: 0o600,
                    });
                },
                SAVE_LOCK_MS
            );
        } catch (error) {
            log.warn(
                { error, file: this.sortedFile },
                "the sorted voices could not be kept; other meetings compare with the voices as they were heard"
            );
        }
    }

    private get sortedFile(): string {
        return join(dirname(this.file), SORTED_VOICES_FILE);
    }

    private async sortedRows(): Promise<SortedVoices[]> {
        const file = Bun.file(this.sortedFile);
        if (!(await file.exists())) {
            return [];
        }

        try {
            const rule = sha256Json(voicePartsRule);
            const { rows } = sortedFileSchema.parse(SafeJSON.parse(await file.text(), { strict: true }));
            return rows.filter((row) => row.rule === rule && row.digest === sortedDigest(row));
        } catch (error) {
            log.warn({ error, file: this.sortedFile }, "the sorted voices are unreadable, so the heard ones count");
            return [];
        }
    }

    private id({ address, backend, segmentationDigest, embeddingDigest, maxVoices }: DetectionKey): string | undefined {
        const versions = this.versions();
        return (
            versions &&
            sha256Json([
                "kept-detection/1",
                { backend, versions, segmentationDigest, embeddingDigest, maxVoices: maxVoices ?? null },
                { recordingGrid, globalRule, globalLocalVoices },
                address,
            ])
        );
    }

    private async rows(): Promise<Row[]> {
        const file = Bun.file(this.file);
        if (!(await file.exists())) {
            return [];
        }

        try {
            return fileSchema.parse(SafeJSON.parse(await file.text(), { strict: true })).rows;
        } catch (error) {
            log.warn({ error, file: this.file }, "the kept voices are unreadable, so the run listens again");
            return [];
        }
    }
}
