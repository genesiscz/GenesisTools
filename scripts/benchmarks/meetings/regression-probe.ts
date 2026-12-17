import { sha256Json } from "@genesiscz/utils/hash";
import { probe } from "../../../src/meetings/lib/engine/comparison/compare";
import { ProbeSession } from "../../../src/meetings/lib/engine/comparison/ProbeSession";
import type { SherpaRequest } from "../../../src/meetings/lib/engine/diarization/SherpaDiarizer";
import { MeetingEngine } from "../../../src/meetings/lib/engine/MeetingEngine";
import { modes, substitute } from "../../../src/meetings/lib/engine/modes";
import { meetingParts } from "../../../src/meetings/lib/engine/modes/parts";
import type { VoiceSamplingInput } from "../../../src/meetings/lib/engine/sampling/VoiceSampler";
import { VerifiedPcm } from "../../../src/meetings/lib/engine/signal/VerifiedPcm";

// Physical selector control. Two generated signals overlap only in the first
// half second. A speech model is free to call these tones silence.
export async function compareAcoustics(models?: SherpaRequest["models"]) {
    const sampleRate = 16000;
    const span = { fromSample: 0, toSample: 6 * sampleRate };
    const overlap = sampleRate / 2;
    const samples = Float32Array.from(
        { length: span.toSample },
        (_, i) => 0.05 * (Math.sin(i * 0.1) + (i < overlap ? Math.sin(i * 0.26) : 0))
    );
    const sourceRevision = sha256Json(["synthetic-overlap-v1", sampleRate, span, overlap]);
    const pcm = VerifiedPcm.create(samples, {
        sourceRevision,
        fromSample: 0,
        pieceId: "piece",
        track: "source-mic",
        channel: 0,
        decodeOrigin: "0",
        clockMapId: "fixture",
        sampleRate,
    });
    const { pcmDigest } = pcm.address;
    const turns = [
        { ...span, group: "a" },
        { fromSample: 0, toSample: overlap, group: "b" },
    ];
    const masks = [{ ...span, kind: "speech" as const }];
    const input: Omit<VoiceSamplingInput, "pcm"> = {
        turns,
        masks,
        span,
        targetGroup: "a",
        upstream: { line: "one", masks: sha256Json(masks), turns: sha256Json(turns) },
    };
    const session = new ProbeSession();
    const run = (reuse: ProbeSession) =>
        probe({
            operation: "sample",
            input,
            upstream: [sourceRevision, pcmDigest],
            session: reuse,
            adapters: meetingParts.sample.ids.map((id) => ({
                id,
                version: 1,
                run: async (row: typeof input) => ({
                    kind: "ok" as const,
                    value: new MeetingEngine(
                        substitute(modes.automatic, { operation: "sample", adapter: id })
                    ).sampler.select({ ...row, pcm }),
                }),
            })),
        });
    const first = await run(session);
    const repeated = await run(new ProbeSession());
    const hit = await run(session);
    const controls = first.map((row, i) => {
        if (row.kind !== "ok") {
            throw new Error(`Invalid sampling control: ${row.kind}`);
        }
        const windows = row.value.windows;
        return {
            name: `D0+S${i}`,
            pcmDigest,
            kind: row.kind,
            parts: substitute(modes.automatic, { operation: "sample", adapter: row.value.selector }).parts,
            keptSamples: windows.reduce((sum, w) => sum + w.toSample - w.fromSample, 0),
            contaminatedSamples: windows.reduce(
                (sum, w) => sum + Math.max(0, Math.min(overlap, w.toSample) - w.fromSample),
                0
            ),
            evidence: row,
            repeatMs: repeated[i]?.activeMs,
            cacheMs: hit[i]?.activeMs,
        };
    });
    const native = substitute(modes.automatic, { operation: "diarize", adapter: "sherpa" });
    const start = performance.now();
    const result = models
        ? await new MeetingEngine(native).diarizer.detect({ models, lines: turns, pcm, timeoutMs: 30000 })
        : { kind: "unavailable" as const, reason: "No model capability in this run" };
    const grouping = [
        {
            name: "D1+S0",
            pcmDigest,
            parts: native.parts,
            kind: result.kind,
            elapsedMs: performance.now() - start,
            evidence: result,
            contaminatedSamples: null,
            keptSamples: null,
        },
        {
            name: "D2+S0",
            pcmDigest,
            kind: "unavailable",
            reason: "No approved second reference backend",
            contaminatedSamples: null,
            keptSamples: null,
        },
    ];
    return {
        version: 1,
        scope: "Generated signals only. No human identity reference.",
        caseDigest: sourceRevision,
        arms: [...controls, ...grouping],
        repeatable: first.every(
            (row, i) =>
                row.outputDigest === repeated[i]?.outputDigest &&
                hit[i]?.hit &&
                hit[i]?.outputDigest === row.outputDigest
        ),
    };
}
