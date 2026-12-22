import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { packageStoreDir } from "@genesiscz/utils/package-store";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { z } from "zod";
import type { PhysicalAddress } from "../signal/VerifiedPcm";
import type { Detection } from "./Diarizer";
import { globalLocalVoices, globalRule } from "./GlobalVoices";
import { detectionSchema } from "./RecordingCapture";
import { recordingGrid } from "./RecordingTurns";

const { log } = logger.scoped("meetings-kept-detections");

/** In a meeting's folder: anonymous turns and voice vectors, beside the vectors of its lines (`voice-lines.json`). */
export const KEPT_DETECTIONS_FILE = "voice-turns.json";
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
    /** Over the key and the value: a file that somebody edited is a miss. */
    digest: z.string(),
    value: z.discriminatedUnion("kind", [detectionSchema, emptySchema]),
});
const fileSchema = z.strictObject({ version: z.literal(VERSION), rows: z.array(rowSchema) });
type Row = z.infer<typeof rowSchema>;

/** Everything a detection depends on, except the runtime's version, which is read here. */
export interface DetectionKey {
    readonly address: PhysicalAddress;
    readonly backend: string;
    readonly segmentationDigest: string;
    readonly embeddingDigest: string;
    readonly maxVoices?: number;
}

/** The anonymous voices of one recording and when each one speaks, with the digest of the model of their vectors. */
export interface KeptVoices {
    readonly encoder: string;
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
        const row = id && (await this.rows()).find((one) => one.key === id);
        if (!row || row.digest !== sha256Json([row.key, row.value]) || row.value.pcmDigest !== key.address.pcmDigest) {
            return undefined;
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
        for (const { value } of await this.rows()) {
            const { runtime, voices = [], turns = [] } = value.kind === "ok" ? value : {};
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
            const row: Row = { key: id, digest: sha256Json([id, value]), value };
            await withFileLock(
                `${this.file}.lock`,
                async () => {
                    const others = (await this.rows()).filter((one) => one.key !== id);
                    const rows = [...others, row].slice(-MAX_ROWS);
                    atomicWriteFileSync(this.file, SafeJSON.stringify({ version: VERSION, rows }), { mode: 0o600 });
                },
                SAVE_LOCK_MS
            );
        } catch (error) {
            log.warn({ error, file: this.file }, "the found voices could not be kept; the next run listens again");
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
