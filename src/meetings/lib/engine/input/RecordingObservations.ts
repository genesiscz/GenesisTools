import type { Seat, TrackKind } from "../../sound";
import type { GuessChannel, LineSpan } from "../../speaker-eligibility";
import type { DetectedRoute } from "../diarization/DetectedRoute";
import type { TurnVoice } from "../diarization/Diarizer";
import { checkRouteClock } from "../diarization/RecordingEvidence";
import type { LineVoiceTrack } from "../embedding/KeptLineVoices";
import { dotOf, unitOf } from "../identity/GroupNaming";
import { type LineNearness, lineVoiceLimits } from "../identity/LineVoice";
import { type MainVoice, mainVoiceOf } from "../identity/MainVoice";
import type { CleanWindow } from "../learning/material";
import {
    MATCH_MIN_SEC,
    type OfferRefusal,
    type SampleOffer,
    type SamplingInterval,
    type VoiceMask,
    type VoiceSampler,
    type VoiceSamplingInput,
} from "../sampling/VoiceSampler";
import { type PieceClockMap, transcriptToSamples } from "../signal/clock";
import { acousticDigest, containsSamples, type PhysicalSpan, type VerifiedPcm } from "../signal/VerifiedPcm";

/** What one side of a recording does in a span: it speaks, it is silent, or only the end of a turn reaches in. */
export type SideActivity = (span: Pick<LineSpan, "fromSec" | "toSec">) => Hearing["opposite"];

export interface Hearing extends LineSpan {
    side: Seat;
    /** The recorder's times and the sound disagree about the channel, and this chose `side`. For a guess only. */
    channel?: GuessChannel;
    verified: boolean;
    /** Absent when the other channel has no independently verified observation. */
    opposite?: "speech" | "clear" | "edge";
    /** The sampler offers the whole line as its sample. A usable interior alone never certifies the entire input. */
    wholeVoice?: boolean;
    /** The stretch the sampler offers as the line's sample, in transcript seconds, with the group of `group`'s ids. */
    window?: { fromSec: number; toSec: number; group: string };
    /** The proof of that sample, when nothing about the line refuses it. */
    cleanWindow?: CleanWindow;
    kind: "single" | "multiple" | "overlap" | "echo" | "uncertain";
    digest: string;
    /** Exclusive physical speech. A different clip selector cannot change this value. */
    samples: number;
    /** Audio sent to the matching stage. It may include padding or trimmed sections. */
    selectedSamples?: number;
    /** The one voice group of a line heard as a single voice. Samples, support of a name and answers read only this. */
    group?: string;
    /** The group that speaks most of the line, under the ids of `group`. Only a guess may read it. Absent on an echo. */
    main?: MainVoice;
    /** The voice that the grouping gave the line before its own sound chose `main` (`voiceByOwnSound`). */
    movedFrom?: string;
    /** The person whom the lines a person named by ear give the group of `main`. */
    earNamed?: string;
    /** Report only: the first reason the line offers no sample window. */
    notWhole?: "unverified" | OfferRefusal;
    /** Report only: the sampler's intervals of the line, with the group ids of `group`. */
    intervals?: readonly SamplingInterval[];
    /** Report only: the first refusal of the line's clean window that does not depend on the sampler's offer. */
    otherRefusal?: string;
    /** Total observed speech on this channel assigned to this anonymous group. */
    share: number;
    seconds: number;
}

/** One turn of the grouping inside a line, in transcript seconds and cut to the line, under the id of `Hearing.group`. */
export interface HeardTurn {
    readonly fromSec: number;
    readonly toSec: number;
    readonly group: string;
    /** The word the turn starts at, where the recorder's own segments say it. Without it the time places the cut. */
    readonly fromWord?: number;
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
    /** The digest of the audio file the voice was heard in. */
    readonly sourceSha?: string;
    /** The measured track the group belongs to. Each piece of a joined recording has groups of its own. */
    readonly recording?: string;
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
            sourceSha: pcm.address.sourceRevision,
            recording: this.revision,
            ...(route.embeddingDigest ? { model: `campplus:${route.embeddingDigest}` } : {}),
        }));
    }

    /**
     * The voice of everything that is said in a span, whoever says it. Undefined for a span outside the track or too
     * quiet for the model, and for a short line whose padding reaches a voice other than `own`: that sound says
     * nothing about who speaks the line.
     */
    async spokenVoice(
        span: Pick<LineSpan, "fromSec" | "toSec">,
        voices: LineVoiceTrack,
        own: string
    ): Promise<number[] | undefined> {
        const { pcm, clock, route } = this.track;
        const { minSec, maxSec } = lineVoiceLimits;
        const fromSec = span.fromSec;
        // A short line takes the sound after it, up to what the model needs.
        const toSec = Math.min(Math.max(span.toSec, fromSec + minSec), fromSec + maxSec);
        const samples = transcriptToSamples(clock, { fromSec, toSec });
        if (!samples || !containsSamples(pcm.address, samples)) {
            return undefined;
        }

        const lineEnd = samples.fromSample + Math.round((span.toSec - fromSec) / clock.secPerSample);
        const reachesAnother = route.result.turns.some(
            (turn) =>
                turn.toSample > lineEnd &&
                turn.fromSample < samples.toSample &&
                acousticDigest([this.revision, turn.group]) !== own
        );
        return reachesAnother ? undefined : voices.voice(samples, () => pcm.copySamples(samples));
    }

    /** How near a line's own sound is to the voice of the line and to the nearest other lasting voice of this track. */
    nearness(vector: readonly number[], main: MainVoice): LineNearness | undefined {
        let own: number | undefined;
        let other: LineNearness["other"];
        for (const voice of this.track.route.voices) {
            const group = acousticDigest([this.revision, voice.group]);
            const known = unitOf(voice.vector);
            if (!known || known.length !== vector.length) {
                continue;
            }

            const cosine = dotOf(vector, known);
            if (group === main.group) {
                own = cosine;
            } else if (voice.seconds >= lineVoiceLimits.other.minSec && cosine > (other?.cosine ?? -1)) {
                other = { group, cosine };
            }
        }

        return own === undefined ? undefined : { own, ...(other ? { other } : {}) };
    }

    /** Reads what this side does in a span. The reader outlives the observation and holds none of its audio. */
    activity(): SideActivity {
        const {
            pcm: { address },
            clock,
            route,
            verified,
        } = this.track;
        return (line) => {
            const span = transcriptToSamples(clock, line);
            if (!verified || !span || !containsSamples(address, span)) {
                return undefined;
            }
            const overlaps = (turn: PhysicalSpan) => turn.fromSample < span.toSample && turn.toSample > span.fromSample;
            if (route.overlapWarnings.some(overlaps)) {
                return "speech";
            }
            // Whole-second transcript times can include the other speaker's last phoneme.
            // Count only turns at the two edges. Even a brief interruption inside is speech.
            const margin = Math.min(address.sampleRate / 2, (span.toSample - span.fromSample) / 20);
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
        };
    }

    /** The grouping's turns inside a line, in order of their start; empty when the line is outside the track. */
    turnsIn(line: LineSpan): HeardTurn[] {
        const { pcm, clock, route } = this.track;
        const span = transcriptToSamples(clock, line);
        if (!span || !containsSamples(pcm.address, span)) {
            return [];
        }

        const seconds = (sample: number) => clock.zeroSec + sample * clock.secPerSample;
        return route.result.turns
            .filter((turn) => turn.fromSample < span.toSample && turn.toSample > span.fromSample)
            .map((turn) => ({
                fromSec: seconds(Math.max(turn.fromSample, span.fromSample)),
                toSec: seconds(Math.min(turn.toSample, span.toSample)),
                group: acousticDigest([this.revision, turn.group]),
            }))
            .sort((a, b) => a.fromSec - b.fromSec);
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
        const offer: SampleOffer | { refused: "unverified" } = !this.track.verified
            ? { refused: "unverified" }
            : echo
              ? { refused: "not-single" }
              : sampler.offer({ span: input.span, intervals: result.intervals, sampleRate: rate, single: group });
        const named = (raw: string) => acousticDigest([this.revision, raw]);
        const { span } = input;
        const offered = "window" in offer ? offer.window : undefined;
        const main = echo ? undefined : mainVoiceOf(result.intervals, rate);
        // A line's own edge keeps the line's own second, so the clean-window key of a whole line never moves.
        const second = (sample: number, edge: number, own: number) =>
            sample === edge ? own : this.clock.zeroSec + sample * this.clock.secPerSample;
        return {
            ...line,
            side: this.side,
            verified: this.track.verified,
            // A stretch may bridge a moment of a second voice. The line is then no clean whole line, whatever it covers.
            wholeVoice: !overlap && offered?.fromSample === span.fromSample && offered.toSample === span.toSample,
            ...(offered
                ? {
                      window: {
                          fromSec: second(offered.fromSample, span.fromSample, line.fromSec),
                          toSec: second(offered.toSample, span.toSample, line.toSec),
                          group: named(offered.group),
                      },
                  }
                : {}),
            ...("refused" in offer ? { notWhole: offer.refused } : {}),
            intervals: result.intervals.map((piece) => ({ ...piece, groups: piece.groups.map(named) })),
            kind,
            digest,
            samples,
            selectedSamples,
            ...(group ? { group: named(group) } : {}),
            ...(main ? { main: { ...main, group: named(main.group) } } : {}),
            share: this.total ? duration / this.total : 0,
            seconds: duration / input.pcm.address.sampleRate,
        };
    }
}
