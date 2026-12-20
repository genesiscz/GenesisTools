import { sha256Json } from "@genesiscz/utils/hash";
import { z } from "zod";
import type { PhysicalAddress } from "../signal/VerifiedPcm";
import type { Detection } from "./Diarizer";
import { globalLocalVoices, globalRule } from "./GlobalVoices";
import { recordingGrid } from "./RecordingTurns";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const span = z.strictObject({ fromSample: z.number().int().nonnegative(), toSample: z.number().int().positive() });
const entries = z
    .array(
        z.strictObject({
            key: digest,
            digest,
            value: z.strictObject({
                kind: z.literal("ok"),
                turns: z
                    .array(span.extend({ group: z.string().regex(/^\d+$/) }))
                    .min(1)
                    .max(10000),
                overlap: z.literal("unknown"),
                overlapWarnings: z.array(span).max(5000).optional(),
                voices: z
                    .array(
                        z.strictObject({
                            group: z.string().regex(/^\d+$/),
                            vector: z.array(z.number()).min(1).max(4096),
                            seconds: z.number().nonnegative(),
                        })
                    )
                    .max(64)
                    .optional(),
                pcmDigest: digest,
                runtime: z
                    .strictObject({
                        backend: z.string(),
                        version: z.string(),
                        nativeDigest: digest,
                        embeddingDigest: digest,
                        segmentationDigest: digest,
                        settings: z.record(z.string(), z.unknown()),
                    })
                    .optional(),
            }),
        })
    )
    .max(32);
type Key = {
    address: PhysicalAddress;
    backend: string;
    segmentationDigest: string;
    embeddingDigest: string;
    /** The roster bound of the request: a replay with other seats must not return the old groups. */
    maxVoices?: number;
};

/** Private transport between two sibling sandboxes. Only anonymous detections can be reused.
 * The application request never supplies a capture. Both sides independently hash the decoded input.
 */
export class RecordingCapture {
    private readonly rows = new Map<string, z.infer<typeof entries>[number]>();

    private key({ address, backend, segmentationDigest, embeddingDigest, maxVoices }: Key) {
        return sha256Json([
            "recorded-turns/1",
            backend,
            segmentationDigest,
            embeddingDigest,
            recordingGrid,
            address,
            ...(maxVoices === undefined ? [] : [{ maxVoices }]),
        ]);
    }

    keep(input: Key, result: Detection) {
        if (
            result.kind !== "ok" ||
            input.address.pcmDigest !== result.pcmDigest ||
            (result.runtime &&
                (input.backend !== result.runtime.backend ||
                    input.embeddingDigest !== result.runtime.embeddingDigest ||
                    input.segmentationDigest !== result.runtime.segmentationDigest ||
                    input.maxVoices !== result.runtime.settings.maxVoices))
        ) {
            throw new Error("Unbound recording capture");
        }
        const { kind, pcmDigest, turns, overlap, overlapWarnings, runtime, voices } = result;
        const key = this.key(input);
        const value = {
            kind,
            pcmDigest,
            turns: [...turns],
            overlap,
            ...(overlapWarnings ? { overlapWarnings: [...overlapWarnings] } : {}),
            ...(voices ? { voices: voices.map((voice) => ({ ...voice, vector: [...voice.vector] })) } : {}),
            ...(runtime ? { runtime } : {}),
        };
        // The schema puts keys into their canonical serialization order before hashing.
        const validated = entries.element.shape.value.parse(value);
        this.rows.set(key, { key, value: validated, digest: sha256Json([key, validated]) });
    }

    lookup(key: Key): Detection {
        const row = this.rows.get(this.key(key));
        const settings = row?.value.runtime?.settings;
        // A capture made under another grouping rule holds that rule's groups.
        const otherRule =
            settings !== undefined &&
            "globalRule" in settings &&
            sha256Json([settings.globalRule, settings.globalLocalVoices]) !==
                sha256Json([globalRule, globalLocalVoices]);
        if (!row || row.value.pcmDigest !== key.address.pcmDigest || otherRule) {
            throw new Error("Missing matching recording capture");
        }
        return structuredClone(row.value);
    }

    export() {
        return structuredClone([...this.rows.values()]);
    }

    static read(raw: unknown) {
        const cache = new RecordingCapture();
        for (const row of entries.parse(raw)) {
            if (cache.rows.has(row.key) || row.digest !== sha256Json([row.key, row.value])) {
                throw new Error("Damaged recording capture");
            }
            cache.rows.set(row.key, row);
        }
        return cache;
    }
}
