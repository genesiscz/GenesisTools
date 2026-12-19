import type { Seat, TrackKind } from "../../sound";
import type { LineSpan } from "../../speaker-eligibility";
import type { DetectedRoute } from "../diarization/DetectedRoute";
import type { TurnVoice } from "../diarization/Diarizer";
import { checkRouteClock } from "../diarization/RecordingEvidence";
import { MATCH_MIN_SEC, type VoiceMask, type VoiceSampler, type VoiceSamplingInput } from "../sampling/VoiceSampler";
import { type PieceClockMap, transcriptToSamples } from "../signal/clock";
import { acousticDigest, containsSamples, type PhysicalSpan, type VerifiedPcm } from "../signal/VerifiedPcm";

export interface Hearing extends LineSpan {
    side: Seat;
    verified: boolean;
    /** Absent when the other channel has no independently verified observation. */
    opposite?: "speech" | "clear" | "edge";
    /** A usable interior alone never certifies the entire input for reuse. */
    wholeVoice?: boolean;
    cleanWindow?: string;
    kind: "single" | "multiple" | "overlap" | "echo" | "uncertain";
    digest: string;
    /** Exclusive physical speech. A different clip selector cannot change this value. */
    samples: number;
    /** Audio sent to the matching stage. It may include padding or trimmed sections. */
    selectedSamples?: number;
    group?: string;
    /** Report only: the first reason the line is not one whole voice. */
    notWhole?: "unverified" | "not-single" | "short" | `interval-${string}`;
    /** Total observed speech on this channel assigned to this anonymous group. */
    share: number;
    seconds: number;
}

/** Report only: seconds of the sampler's intervals and of its refused intervals, by reason. */
export interface SamplingTally {
    intervals: Record<string, number>;
    excluded: Record<string, number>;
}

/** One anonymous voice group of a recorded track with the grouping's pooled vector. It names nobody. */
export interface GroupVoiceRow extends TurnVoice {
    readonly seat: Seat;
    readonly track: TrackKind;
    /** The encoder of the vector, in the voice library's model id form; absent when the runtime did not say. */
    readonly model?: string;
}

interface MeasuredTrack {
    pcm: VerifiedPcm;
    clock: PieceClockMap;
    route: DetectedRoute;
    seat: Seat;
    verified: boolean;
}

/** One detector result per physical piece. Looking up another line only slices that result. */
export class RecordingObservations {
    readonly clock: PieceClockMap;
    readonly side: Seat;
    readonly revision: string;
    private readonly duration = new Map<string, number>();
    private total = 0;
    constructor(private readonly track: MeasuredTrack) {
        const { pcm, clock, route, seat } = track;
        checkRouteClock(pcm, clock);
        if ((pcm.address.track === "source-mic" || pcm.address.track === "mic-raw") !== (seat === "mic")) {
            throw new Error("Physical track differs from the requested seat");
        }
        const view = route.view(pcm);
        this.clock = clock;
        this.side = seat;
        this.revision = acousticDigest([
            pcm.address,
            view.backend,
            view.embeddingDigest,
            view.result.turns,
            view.overlapWarnings,
        ]);
        for (const row of view.result.turns) {
            const samples = row.toSample - row.fromSample;
            this.duration.set(row.group, (this.duration.get(row.group) ?? 0) + samples);
            this.total += samples;
        }
    }

    /** The pooled vector of each anonymous group of this track, under the same id as `Hearing.group`. */
    groupVoices(): GroupVoiceRow[] {
        const { route, pcm } = this.track;
        return route.voices.map((voice) => ({
            ...voice,
            group: acousticDigest([this.revision, voice.group]),
            seat: this.side,
            track: pcm.address.track,
            ...(route.embeddingDigest ? { model: `campplus:${route.embeddingDigest}` } : {}),
        }));
    }

    activityAt(line: Pick<LineSpan, "fromSec" | "toSec">): Hearing["opposite"] {
        const { pcm, clock, route, verified } = this.track;
        const span = transcriptToSamples(clock, line);
        if (!verified || !span || !containsSamples(pcm.address, span)) {
            return undefined;
        }
        const overlaps = (turn: PhysicalSpan) => turn.fromSample < span.toSample && turn.toSample > span.fromSample;
        if (route.overlapWarnings.some(overlaps)) {
            return "speech";
        }
        // Whole-second transcript times can include the other speaker's last phoneme.
        // Count only turns at the two edges. Even a brief interruption inside is speech.
        const margin = Math.min(pcm.address.sampleRate / 2, (span.toSample - span.fromSample) / 20);
        let head = 0;
        let tail = 0;
        for (const turn of route.result.turns) {
            if (!overlaps(turn)) {
                continue;
            }
            if (turn.fromSample <= span.fromSample && turn.toSample - span.fromSample <= margin) {
                head = Math.max(head, turn.toSample - span.fromSample);
            } else if (turn.toSample >= span.toSample && span.toSample - turn.fromSample <= margin) {
                tail = Math.max(tail, span.toSample - turn.fromSample);
            } else {
                return "speech";
            }
        }
        if (head + tail > margin) {
            return "speech";
        }
        return head || tail ? "edge" : "clear";
    }

    input(line: LineSpan, echo: boolean): VoiceSamplingInput | undefined {
        const { pcm, route, clock } = this.track;
        const span = transcriptToSamples(clock, line);
        if (!span || !containsSamples(pcm.address, span)) {
            return undefined;
        }
        const overlaps = (t: PhysicalSpan) => t.fromSample < span.toSample && t.toSample > span.fromSample;
        const turns = route.result.turns.filter(overlaps);
        const masks: VoiceMask[] = turns.map(({ fromSample, toSample }) => ({ fromSample, toSample, kind: "speech" }));
        for (const warning of route.overlapWarnings.filter(overlaps)) {
            masks.push({ ...warning, kind: "overlap" });
        }
        if (echo) {
            masks.push({ ...span, kind: "echo" });
        }
        return {
            pcm,
            span,
            turns,
            masks,
            anonymousOnly: true,
            upstream: {
                line: acousticDigest([line.index, line.fromSec, line.toSec]),
                turns: this.revision,
                masks: acousticDigest(masks),
            },
        };
    }

    observe(line: LineSpan, sampler: VoiceSampler, echo: boolean, tally?: SamplingTally): Hearing | undefined {
        const input = this.input(line, echo);
        if (!input) {
            return undefined;
        }
        const result = sampler.select(input);
        const rate = input.pcm.address.sampleRate;
        if (tally) {
            for (const row of result.intervals) {
                tally.intervals[row.reason] =
                    (tally.intervals[row.reason] ?? 0) + (row.toSample - row.fromSample) / rate;
            }

            for (const row of result.excluded) {
                tally.excluded[row.reason] = (tally.excluded[row.reason] ?? 0) + (row.toSample - row.fromSample) / rate;
            }
        }

        const groups = new Set(input.turns.map((t) => t.group));
        const overlap = result.intervals.some((i) => i.reason === "overlap");
        const selected = echo ? [] : result.windows;
        const selectedSamples = selected.reduce((sum, w) => sum + w.toSample - w.fromSample, 0);
        const samples = result.intervals.reduce(
            (sum, slice) =>
                slice.masks.includes("speech") &&
                !slice.masks.includes("echo") &&
                !slice.masks.includes("overlap") &&
                slice.groups.length === 1
                    ? sum + slice.toSample - slice.fromSample
                    : sum,
            0
        );
        const enoughSpeech = samples >= Math.ceil(input.pcm.address.sampleRate * MATCH_MIN_SEC);
        const digest = acousticDigest([result.upstreamDigest, result.selector, result.version, selected]);
        const kind = echo
            ? "echo"
            : overlap
              ? "overlap"
              : groups.size > 1
                ? "multiple"
                : groups.size === 1 && enoughSpeech
                  ? "single"
                  : "uncertain";
        const group = kind === "single" ? groups.values().next().value : undefined;
        const duration = group ? (this.duration.get(group) ?? 0) : 0;
        const unclean = result.intervals.find((interval) => interval.reason !== "clean");
        const notWhole: Hearing["notWhole"] = !this.track.verified
            ? "unverified"
            : kind !== "single"
              ? "not-single"
              : input.span.toSample - input.span.fromSample < 1.5 * rate
                ? "short"
                : !result.intervals.length
                  ? "interval-none"
                  : unclean
                    ? `interval-${unclean.reason}`
                    : undefined;
        return {
            ...line,
            side: this.side,
            verified: this.track.verified,
            wholeVoice: notWhole === undefined,
            ...(notWhole ? { notWhole } : {}),
            kind,
            digest,
            samples,
            selectedSamples,
            ...(group ? { group: acousticDigest([this.revision, group]) } : {}),
            share: this.total ? duration / this.total : 0,
            seconds: duration / input.pcm.address.sampleRate,
        };
    }
}
