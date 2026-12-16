import { isPersonActor } from "@genesiscz/utils/meetings/record";
import { seatIntervalsFor } from "@genesiscz/utils/meetings/seats";
import type { LineVoice } from "@genesiscz/utils/meetings/voice-features";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { meetingVoiceAnchors } from "../../voice";
import type { VoiceTurn } from "../sampling/VoiceSampler";
import { type VerifiedPcm, validPhysicalSpan } from "../signal/VerifiedPcm";

export type AnonymousTurn = VoiceTurn;

export type TurnResult =
    | { kind: "ok"; turns: readonly AnonymousTurn[]; overlap: "unknown"; pcmDigest: string }
    | { kind: "empty"; reason: "silence" | "none-observed"; turns: readonly []; pcmDigest: string }
    | { kind: "unavailable" | "cancelled"; reason: string };

function validTurn(t: AnonymousTurn): boolean {
    return !!t.group.trim() && validPhysicalSpan(t);
}

/** Captured source-label proxy. Group ids must be anonymous and local to this exact route. */
export function capturedTurns({ pcm, lines }: { pcm: VerifiedPcm; lines: readonly AnonymousTurn[] }): TurnResult {
    const { fromSample, toSample, pcmDigest } = pcm.address;
    if (lines.some((t) => !validTurn(t) || t.fromSample < fromSample || t.toSample > toSample)) {
        return { kind: "unavailable", reason: "invalid turn address" };
    }

    return lines.length
        ? {
              kind: "ok",
              turns: Object.freeze(
                  lines.map(({ fromSample, toSample, group }) => Object.freeze({ fromSample, toSample, group }))
              ),
              overlap: "unknown",
              pcmDigest,
          }
        : { kind: "empty", reason: "none-observed", turns: [], pcmDigest };
}

export interface TurnProjection {
    /** Each row is an unambiguous single-group line from a frozen, independently calibrated separation mapping. */
    readonly lines: readonly {
        readonly index: number;
        readonly group: string;
        readonly candidates: readonly string[];
        readonly separation: number;
    }[];
    readonly mappingDigest: string;
    readonly anchorPolicy: "confirmed" | "human-only";
}

/** This private projection can reach only the existing shared-device listening rule. Never derive confidence from a group id. */
export function projectTurnClusters(
    input: Parameters<typeof meetingVoiceAnchors>[0] & { projection: TurnProjection }
): LineVoice[] {
    const { features, projection, record, channel, micChannel } = input;
    const ungrouped = features.map(({ cluster: _old, ...line }) => line);
    const rows = new Map(projection.lines.map((row) => [row.index, row]));
    if (
        !/^[a-f0-9]{64}$/.test(projection.mappingDigest) ||
        rows.size !== projection.lines.length ||
        channel !== micChannel ||
        ![0, 1].includes(channel) ||
        !record.seats ||
        !["confirmed", "human-only"].includes(projection.anchorPolicy)
    ) {
        return ungrouped;
    }

    const names = new Map<string, Set<string>>();
    const blocked = new Set<string>();
    const indexes = new Set(features.filter((l) => (l.channels[channel]?.rms ?? 0) > 0.002).map((l) => l.index));
    for (const anchor of meetingVoiceAnchors(input)) {
        const row = rows.get(anchor.index);
        if (!row || !indexes.has(row.index)) {
            continue;
        }

        if (
            !anchor.speaker ||
            anchor.mixed ||
            !(row.separation >= 0.8 && row.separation <= 1) ||
            !row.candidates.some((person) => sameName(person, anchor.speaker!))
        ) {
            blocked.add(row.group);
            continue;
        }

        if (projection.anchorPolicy === "human-only" && !anchor.actors.every(isPersonActor)) {
            continue;
        }

        const speakers = names.get(row.group) ?? new Set<string>();
        speakers.add(anchor.speaker);
        names.set(row.group, speakers);
    }

    const ids = new Map(Array.from(names.keys(), (key, index) => [key, index]));
    const lines = new Map(lineEvidence(input.transcript, { segments: [], speaking: [] }).map((l) => [l.index, l]));
    return ungrouped.map((feature) => {
        const row = rows.get(feature.index);
        const line = lines.get(feature.index);
        if (
            !row?.group.trim() ||
            !line ||
            !indexes.has(feature.index) ||
            blocked.has(row.group) ||
            !(row.separation >= 0 && row.separation <= 1)
        ) {
            return feature;
        }

        const speakers = names.get(row.group);
        const speaker = speakers?.size === 1 ? [...speakers][0] : undefined;
        if (
            !speaker ||
            !row.candidates.some((person) => sameName(person, speaker)) ||
            !seatIntervalsFor(record.seats!, speaker).some(
                (span) =>
                    span.side === "mic" && span.fromSec <= line.startSec && line.endSec <= (span.toSec ?? Infinity)
            )
        ) {
            return feature;
        }

        return { ...feature, cluster: { id: ids.get(row.group)!, speaker, confidence: row.separation } };
    });
}

// One-to-one maximum overlap by the Hungarian algorithm. A greedy relabel can charge confusion to a perfect split.
// Zero-weight dummy speakers cover missing and extra groups. Only the matched duration is used, never a person's name.
function matchedSpeech(weights: number[][]): number {
    const n = weights.length;
    const rowPrice = new Float64Array(n + 1);
    const colPrice = new Float64Array(n + 1);
    const assigned = new Int32Array(n + 1);
    const previous = new Int32Array(n + 1);
    for (let i = 1; i <= n; i++) {
        assigned[0] = i;
        const slack = new Float64Array(n + 1).fill(Infinity);
        const seen = new Set<number>();
        let col = 0;
        do {
            seen.add(col);
            const row = assigned[col]!;
            let step = Infinity;
            let next = 0;
            for (let j = 1; j <= n; j++) {
                if (seen.has(j)) {
                    continue;
                }

                const cost = -weights[row - 1]![j - 1]! - rowPrice[row]! - colPrice[j]!;
                if (cost < slack[j]!) {
                    slack[j] = cost;
                    previous[j] = col;
                }

                if (slack[j]! < step) {
                    step = slack[j]!;
                    next = j;
                }
            }

            for (let j = 0; j <= n; j++) {
                if (seen.has(j)) {
                    rowPrice[assigned[j]!]! += step;
                    colPrice[j]! -= step;
                } else {
                    slack[j]! -= step;
                }
            }
            col = next;
        } while (assigned[col]);

        do {
            const parent = previous[col]!;
            assigned[col] = assigned[parent]!;
            col = parent;
        } while (col);
    }

    return colPrice[0]!;
}

/** No collar. Miss, false alarm and confusion are speaker-samples. Overlap is elapsed samples with >=2 voices. */
export function scoreTurns(reference: readonly AnonymousTurn[], predicted: readonly AnonymousTurn[]) {
    const groups = (turns: readonly AnonymousTurn[]) => [...new Set(turns.map((t) => t.group))];
    const actual = groups(reference);
    const proposal = groups(predicted);
    const size = Math.max(actual.length, proposal.length);
    if (
        size > 128 ||
        reference.length + predicted.length > 20000 ||
        reference.some((t) => !validTurn(t)) ||
        predicted.some((t) => !validTurn(t))
    ) {
        throw new Error("Unscorable turn set");
    }

    const weights = Array.from({ length: size }, () => Array<number>(size).fill(0));
    const events = (turns: readonly AnonymousTurn[], ids: string[]) => {
        const active = new Map<number, number>();
        const changes = turns.flatMap((t) => {
            const id = ids.indexOf(t.group);
            return [
                { at: t.fromSample, delta: 1, id, active },
                { at: t.toSample, delta: -1, id, active },
            ];
        });
        return { changes, active };
    };
    const a = events(reference, actual);
    const b = events(predicted, proposal);
    const changes = [...a.changes, ...b.changes].sort((x, y) => x.at - y.at);
    let referenceSamples = 0;
    let missedSamples = 0;
    let falseSamples = 0;
    let overlapSamples = 0;
    let missedOverlapSamples = 0;
    let falseOverlapSamples = 0;
    let previous = 0;
    const splits = new Map<number, Set<number>>();
    for (const { at, delta, id, active } of changes) {
        const length = at - previous;
        const truth = a.active.size;
        const guess = b.active.size;
        referenceSamples += truth * length;
        missedSamples += Math.max(0, truth - guess) * length;
        falseSamples += Math.max(0, guess - truth) * length;

        if (truth >= 2) {
            overlapSamples += length;
            if (guess < 2) {
                missedOverlapSamples += length;
            }
        } else if (guess >= 2) {
            falseOverlapSamples += length;
        }

        if (length) {
            for (const r of a.active.keys()) {
                for (const c of b.active.keys()) {
                    weights[r]![c]! += length;
                    // Overlap by itself is not evidence that a speaker fragmented into multiple clusters.
                    if (truth === 1 && guess === 1) {
                        const parts = splits.get(r) ?? new Set<number>();
                        parts.add(c);
                        splits.set(r, parts);
                    }
                }
            }
        }

        const count = (active.get(id) ?? 0) + delta;
        if (count) {
            active.set(id, count);
        } else {
            active.delete(id);
        }

        previous = at;
    }
    const fragments = [...splits.values()].reduce((total, parts) => total + parts.size - 1, 0);
    const confusionSamples = referenceSamples - missedSamples - matchedSpeech(weights);
    return {
        referenceSamples,
        missedSamples,
        falseSamples,
        confusionSamples,
        overlapSamples,
        missedOverlapSamples,
        falseOverlapSamples,
        fragments,
    };
}
