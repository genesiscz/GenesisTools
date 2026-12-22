import {
    acousticDigest,
    containsSamples,
    type PhysicalSpan,
    type VerifiedPcm,
    validPhysicalSpan,
} from "../signal/VerifiedPcm";

import type { SamplerId } from "./registry";

type MaskKind = "speech" | "quiet" | "overlap" | "echo" | "unknown";

export interface VoiceTurn extends PhysicalSpan {
    readonly group: string;
}

export interface VoiceMask extends PhysicalSpan {
    readonly kind: MaskKind;
}

export interface VoiceSamplingInput {
    readonly pcm: VerifiedPcm;
    readonly span: PhysicalSpan;
    readonly targetGroup?: string;
    /** A detector cannot certify that an apparent single voice is safe to attribute or reuse. */
    readonly anonymousOnly?: true;
    readonly upstream: {
        readonly line: string;
        /** Identity of the independently declared turn artifact, or a label for its absence. */
        readonly turns: string;
        readonly masks: string;
        readonly eligibility?: string;
        readonly model?: string;
        readonly library?: string;
        readonly matchPolicy?: string;
    };
    readonly turns: readonly VoiceTurn[];
    readonly masks: readonly VoiceMask[];
}

export type IntervalReason = "clean" | "quiet" | "overlap" | "echo" | "uncertain" | "other-voice";

export interface SamplingInterval extends PhysicalSpan {
    readonly reason: IntervalReason;
    readonly masks: readonly MaskKind[];
    readonly groups: readonly string[];
}

/** An anonymous excerpt alone can neither name a line nor teach a profile. */
export type VoiceWindow = PhysicalSpan &
    (
        | { readonly turnGroup: string; readonly canTeach: false }
        | { readonly turnGroup?: never; readonly canTeach: boolean }
    );

export interface VoiceWindowSelection {
    readonly selector: SamplerId;
    readonly version: 1;
    readonly upstreamDigest: string;
    readonly windows: readonly VoiceWindow[];
    /** Upstream evidence in physical time, before the selector trims or caps the matching windows. */
    readonly intervals: readonly SamplingInterval[];
    readonly excluded: readonly (PhysicalSpan & { readonly reason: IntervalReason | "trimmed-or-too-short" })[];
}

export const MATCH_MIN_SEC = 0.4;
const TEACH_MIN_SEC = 1.5;

/** Report only: why a line offers no sample window. */
export type OfferRefusal = "not-single" | "short" | "shared" | `interval-${IntervalReason | "none"}`;

/** The one stretch of a line that may stand for the line's voice in a sample, or why the line offers none. */
export type SampleOffer = { readonly window: VoiceTurn } | { readonly refused: OfferRefusal };

export interface OfferInput {
    readonly span: PhysicalSpan;
    readonly intervals: readonly SamplingInterval[];
    readonly sampleRate: number;
    /** The line's one voice group, when the line holds one group, no overlap and enough exclusive speech. */
    readonly single?: string;
}

function intervalReason({
    groups,
    masks,
    target,
}: {
    groups: readonly string[];
    masks: readonly MaskKind[];
    target?: string;
}): IntervalReason {
    if (masks.includes("echo")) {
        return "echo";
    }

    if (masks.includes("overlap") || groups.length > 1) {
        return "overlap";
    }

    const speech = masks.includes("speech");
    const quiet = masks.includes("quiet");
    if (masks.includes("unknown") || (speech && quiet) || (quiet && groups.length > 0)) {
        return "uncertain";
    }

    if (quiet) {
        return "quiet";
    }

    if (!speech || groups.length !== 1 || target === undefined) {
        return "uncertain";
    }

    return groups[0] === target ? "clean" : "other-voice";
}

function partitions(input: VoiceSamplingInput, unit: "line" | "turn"): SamplingInterval[] {
    const { span, turns, masks, targetGroup } = input;
    const boundaries = new Set([span.fromSample, span.toSample]);
    const intersects = (other: PhysicalSpan) => other.fromSample < span.toSample && other.toSample > span.fromSample;
    const relevantTurns = turns.filter(intersects);
    const relevantMasks = masks.filter(intersects);
    const distinctGroups = new Set(relevantTurns.map((turn) => turn.group));
    const target = targetGroup ?? (distinctGroups.size === 1 ? relevantTurns[0]?.group : undefined);
    for (const other of [...relevantTurns, ...relevantMasks]) {
        boundaries.add(Math.max(span.fromSample, other.fromSample));
        boundaries.add(Math.min(span.toSample, other.toSample));
    }

    const ordered = [...boundaries].sort((a, b) => a - b);
    return ordered.slice(1).map((toSample, i) => {
        const fromSample = ordered[i]!;
        const covers = (other: PhysicalSpan) => other.fromSample <= fromSample && other.toSample >= toSample;
        const groups = [...new Set(relevantTurns.filter(covers).map((turn) => turn.group))].sort();
        const contributing = [...new Set(relevantMasks.filter(covers).map((mask) => mask.kind))].sort();
        return {
            fromSample,
            toSample,
            reason: intervalReason({
                groups,
                masks: contributing,
                target: target ?? (unit === "turn" ? groups[0] : undefined),
            }),
            masks: contributing,
            groups,
        };
    });
}

export function cleanRuns(intervals: readonly SamplingInterval[]): VoiceTurn[] {
    const runs: VoiceTurn[] = [];
    for (const interval of intervals) {
        if (interval.reason !== "clean") {
            continue;
        }

        const last = runs[runs.length - 1];
        const { fromSample, toSample } = interval;
        const group = interval.groups[0]!;
        if (last?.toSample === fromSample && last.group === group) {
            runs[runs.length - 1] = { fromSample: last.fromSample, toSample, group };
        } else {
            runs.push({ fromSample, toSample, group });
        }
    }

    return runs;
}

function excludedIntervals(
    intervals: readonly SamplingInterval[],
    windows: readonly VoiceWindow[]
): VoiceWindowSelection["excluded"] {
    const orderedWindows = windows.toSorted((a, b) => a.fromSample - b.fromSample);
    return intervals.flatMap(({ fromSample, toSample, reason }) => {
        const rejected: (PhysicalSpan & { reason: IntervalReason | "trimmed-or-too-short" })[] = [];
        const why = reason === "clean" ? "trimmed-or-too-short" : reason;
        let next = fromSample;
        for (const window of orderedWindows) {
            if (window.toSample <= next || window.fromSample >= toSample) {
                continue;
            }

            if (window.fromSample > next) {
                rejected.push({ fromSample: next, toSample: window.fromSample, reason: why });
            }

            next = Math.min(window.toSample, toSample);
        }

        if (next < toSample) {
            rejected.push({ fromSample: next, toSample, reason: why });
        }

        return rejected;
    });
}

export function voiceSamplingDigest(input: VoiceSamplingInput): string {
    const { address } = input.pcm;
    const u = input.upstream;
    return acousticDigest([
        input.anonymousOnly ? "anonymous-sampling-input/1" : "voice-sampling-input/1",
        address.sourceRevision,
        address.pieceId,
        address.presentationId,
        address.track,
        address.channel,
        address.fromSample,
        address.toSample,
        address.sampleRate,
        address.decodeOrigin,
        address.pcmDigest,
        address.clockMapId,
        input.span.fromSample,
        input.span.toSample,
        input.targetGroup,
        u.line,
        u.turns,
        u.masks,
        u.eligibility,
        u.model,
        u.library,
        u.matchPolicy,
        input.turns.map(({ fromSample, toSample, group }) => [fromSample, toSample, group]),
        input.masks.map(({ fromSample, toSample, kind }) => [fromSample, toSample, kind]),
    ]);
}

export abstract class VoiceSampler {
    readonly acceptsCachedLines: boolean = false;
    abstract readonly id: SamplerId;
    protected readonly unit: "line" | "turn" = "line";
    protected minimumSamples(rate: number) {
        return Math.ceil(MATCH_MIN_SEC * rate);
    }
    protected abstract cut(input: VoiceSamplingInput, intervals: readonly SamplingInterval[]): VoiceWindow[];
    /** The whole line, when it is one voice group and every interval of it is clean. */
    offer({ span, intervals, sampleRate, single }: OfferInput): SampleOffer {
        if (single === undefined) {
            return { refused: "not-single" };
        }

        if (span.toSample - span.fromSample < TEACH_MIN_SEC * sampleRate) {
            return { refused: "short" };
        }

        if (!intervals.length) {
            return { refused: "interval-none" };
        }

        const unclean = intervals.find((interval) => interval.reason !== "clean");
        if (unclean) {
            return { refused: `interval-${unclean.reason}` };
        }

        return { window: { fromSample: span.fromSample, toSample: span.toSample, group: single } };
    }
    select(input: VoiceSamplingInput): VoiceWindowSelection {
        const { pcm, span, upstream, turns, masks } = input;
        if (
            !containsSamples(pcm.address, span) ||
            !upstream.line ||
            !upstream.turns ||
            !upstream.masks ||
            turns.some((turn) => !validPhysicalSpan(turn) || !turn.group) ||
            masks.some(
                (mask) =>
                    !validPhysicalSpan(mask) || !["speech", "quiet", "overlap", "echo", "unknown"].includes(mask.kind)
            )
        ) {
            throw new RangeError("Invalid physical bounds or provenance on voice sampling input");
        }

        const { sampleRate } = pcm.address;
        const intervals = partitions(input, this.unit);
        const minimum = this.minimumSamples(sampleRate);
        const windows = this.cut(input, intervals)
            .filter(({ fromSample, toSample }) => toSample - fromSample >= minimum)
            .map((window): VoiceWindow => {
                if (window.turnGroup !== undefined) {
                    return { ...window, canTeach: false };
                }
                const { fromSample, toSample, canTeach } = window;
                return {
                    fromSample,
                    toSample,
                    canTeach:
                        !input.anonymousOnly &&
                        canTeach &&
                        toSample - fromSample >= Math.ceil(TEACH_MIN_SEC * sampleRate),
                };
            })
            // The current matcher consumes its first ready channel. Use the longest cut first, with a stable tie break.
            .sort((a, b) => b.toSample - b.fromSample - (a.toSample - a.fromSample) || a.fromSample - b.fromSample);
        return {
            version: 1,
            selector: this.id,
            upstreamDigest: voiceSamplingDigest(input),
            windows,
            intervals,
            excluded: excludedIntervals(intervals, windows),
        };
    }
}
