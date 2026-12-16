import {
    acousticDigest,
    containsSamples,
    type PhysicalSpan,
    type VerifiedPcm,
    validPhysicalSpan,
} from "../signal/VerifiedPcm";

export type VoiceSampler = "whole-line" | "clean-interior" | "bounded-window";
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

type IntervalReason = "clean" | "quiet" | "overlap" | "echo" | "uncertain" | "other-voice";

export interface SamplingInterval extends PhysicalSpan {
    readonly reason: IntervalReason;
    readonly masks: readonly MaskKind[];
    readonly groups: readonly string[];
}

export interface VoiceWindow extends PhysicalSpan {
    /** Acoustic eligibility only. The decision journal owns permission to teach. */
    readonly canTeach: boolean;
}

export interface VoiceWindowSelection {
    readonly selector: VoiceSampler;
    readonly version: 1;
    readonly upstreamDigest: string;
    readonly windows: readonly VoiceWindow[];
    /** Upstream evidence in physical time, before the selector trims or caps the matching windows. */
    readonly intervals: readonly SamplingInterval[];
    readonly excluded: readonly (PhysicalSpan & { readonly reason: IntervalReason | "trimmed-or-too-short" })[];
}

const INTERIOR_MARGIN_SEC = 0.08;
const MATCH_MIN_SEC = 0.4;
const MAX_WINDOW_SEC = 2.5;
const TEACH_MIN_SEC = 1.5;

function intervalReason(groups: readonly string[], masks: readonly MaskKind[], target?: string): IntervalReason {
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

function partitions(input: VoiceSamplingInput): SamplingInterval[] {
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
            reason: intervalReason(groups, contributing, target),
            masks: contributing,
            groups,
        };
    });
}

function cleanRuns(intervals: readonly SamplingInterval[]): PhysicalSpan[] {
    const runs: PhysicalSpan[] = [];
    for (const interval of intervals) {
        if (interval.reason !== "clean") {
            continue;
        }

        const last = runs[runs.length - 1];
        const { fromSample, toSample } = interval;
        if (last?.toSample === fromSample) {
            runs[runs.length - 1] = { fromSample: last.fromSample, toSample };
        } else {
            runs.push({ fromSample, toSample });
        }
    }

    return runs;
}

const selectWindows = {
    "whole-line": (input, intervals) =>
        intervals.every((interval) => interval.reason === "quiet")
            ? []
            : [
                  {
                      fromSample: input.span.fromSample,
                      toSample: input.span.toSample,
                      canTeach: intervals.every((interval) => interval.reason === "clean"),
                  },
              ],
    "clean-interior": (input, intervals) => {
        const margin = Math.ceil(INTERIOR_MARGIN_SEC * input.pcm.address.sampleRate);
        return cleanRuns(intervals).map(({ fromSample, toSample }) => ({
            fromSample: fromSample + margin,
            toSample: toSample - margin,
            canTeach: true,
        }));
    },
    "bounded-window": (input, intervals) => {
        const limit = Math.floor(MAX_WINDOW_SEC * input.pcm.address.sampleRate);
        return cleanRuns(intervals).flatMap(({ fromSample, toSample }) => {
            // Equal partitions keep a usable tail when the run is just over the cap.
            const count = Math.ceil((toSample - fromSample) / limit);
            return Array.from({ length: count }, (_, i) => ({
                fromSample: fromSample + Math.floor(((toSample - fromSample) * i) / count),
                toSample: fromSample + Math.floor(((toSample - fromSample) * (i + 1)) / count),
                canTeach: true,
            }));
        });
    },
} satisfies Record<VoiceSampler, (input: VoiceSamplingInput, intervals: readonly SamplingInterval[]) => VoiceWindow[]>;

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
        "voice-sampling-input/1",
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

export function sampleVoiceWindows(selector: VoiceSampler, input: VoiceSamplingInput): VoiceWindowSelection {
    const { pcm, span, upstream, turns, masks } = input;
    if (
        !containsSamples(pcm.address, span) ||
        !upstream.line ||
        !upstream.turns ||
        !upstream.masks ||
        turns.some((turn) => !validPhysicalSpan(turn) || !turn.group) ||
        masks.some(
            (mask) => !validPhysicalSpan(mask) || !["speech", "quiet", "overlap", "echo", "unknown"].includes(mask.kind)
        )
    ) {
        throw new RangeError("Invalid physical bounds or provenance on voice sampling input");
    }

    const { sampleRate } = pcm.address;
    const intervals = partitions(input);
    const minimum = selector === "whole-line" ? 1 : Math.ceil(MATCH_MIN_SEC * sampleRate);
    const windows = selectWindows[selector](input, intervals)
        .filter(({ fromSample, toSample }) => toSample - fromSample >= minimum)
        .map(({ fromSample, toSample, canTeach }) => ({
            fromSample,
            toSample,
            canTeach: canTeach && toSample - fromSample >= Math.ceil(TEACH_MIN_SEC * sampleRate),
        }))
        // The current matcher consumes its first ready channel. Use the longest cut first, with a stable tie break.
        .sort((a, b) => b.toSample - b.fromSample - (a.toSample - a.fromSample) || a.fromSample - b.fromSample);
    return {
        version: 1,
        selector,
        upstreamDigest: voiceSamplingDigest(input),
        windows,
        intervals,
        excluded: excludedIntervals(intervals, windows),
    };
}
