import { existsSync } from "node:fs";
import { join } from "node:path";

import { EMBEDDING_MODEL, SEGMENTATION_MODEL } from "@genesiscz/utils/ai/local/runtimes/sherpa/models";
import { AudioDecodeStalledError, toFloat32AudioTrack } from "@genesiscz/utils/audio/converter";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import { logger } from "@genesiscz/utils/logger";
import { type ChannelCut, channelCut } from "@genesiscz/utils/meetings/channel-cut";
import type { AcousticShare } from "@genesiscz/utils/meetings/echo";
import {
    type ChannelCalibration,
    type ChannelLayout,
    calibrateRange,
    readCachedChannelEnergy,
} from "@genesiscz/utils/meetings/energy";
import type { SourceAudioPiece } from "@genesiscz/utils/meetings/record";
import {
    type MeetingSeats,
    remoteSeatNames,
    roomSeatNames,
    type SameSeatPerson,
} from "@genesiscz/utils/meetings/seats";
import { voiceLineKeys } from "@genesiscz/utils/meetings/voice-library";
import { profiler } from "@genesiscz/utils/profile";
import { channelWords } from "@genesiscz/utils/transcribe/channel-words";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { probeAudio } from "../../audio";
import type { OpenedMeeting } from "../../opened-meeting";
import type { Seat } from "../../sound";
import { recordSourceAudio } from "../../source-audio";
import { channelFor, type GuessChannel, guessSideFor } from "../../speaker-eligibility";
import type { SamplingEvidence } from "../../speaker-labels/voice";
import { mergeMatcher } from "../../speaker-scores";
import type { SuggestInputs } from "../../suggest";
import { detectLimitMs } from "../diarization/Diarizer";
import { KeptDetections, NOT_HEARD } from "../diarization/KeptDetections";
import type { VoiceBounds } from "../diarization/VoiceLinker";
import type { HeardPart } from "../identity/ChannelCuts";
import { type LentVoice, lendsItsName, type MainVoice } from "../identity/MainVoice";
import { earNamedVoices, offersAnotherVoice, oppositeOfSample, sampleProof } from "../learning/heard-voice";
import type { MeetingEngine } from "../MeetingEngine";
import { MAX_RECORDING_SEC } from "../signal/ChannelEvidence";
import { channelForSeat } from "../signal/channel";
import { type PieceClockInput, sourceClock, transcriptToSamples } from "../signal/clock";
import { acousticDigest, VerifiedPcm } from "../signal/VerifiedPcm";
import {
    type GroupVoiceRow,
    type HeardTurn,
    type Hearing,
    RecordingObservations,
    type SamplingTally,
    type SideActivity,
} from "./RecordingObservations";

const scope = profiler.scope("meetings-parts");
const rate = 16000;

/** The people the record seats on one side, plus one spare voice. No bound when the record seats nobody there.
 * `same` folds one person under two spellings into one voice. */
export function voiceBounds(
    seats: MeetingSeats | undefined,
    seat: Seat,
    same?: SameSeatPerson
): VoiceBounds | undefined {
    const people = (seat === "mic" ? roomSeatNames(seats, same) : remoteSeatNames(seats, same)).length;
    return people ? { maxVoices: people + 1 } : undefined;
}

export interface UnheardSound {
    /** Without a side: both. */
    side?: Seat;
    reason: string;
}

/** Machine-only measurements. No paths, transcript text, voices or sample vectors in the report. */
export interface RecordingReport {
    layout?: ChannelLayout;
    detector: string;
    sampler: string;
    profiles?: {
        policy: string;
        eligible: number;
        excluded: number;
        /** Library samples left out, by reason (`RecordingProfiles` names why a proof is missing). */
        excludedBy?: Record<string, number>;
        /** The second tier: samples that may support a guess only, and why the rest stay out of it. */
        guess?: { eligible: number; excludedBy: Record<string, number> };
        cleanWindows: number;
        voiceLabels: number;
    };
    /** Anonymous groups with a pooled vector from the grouping. */
    groupVoices?: number;
    /** Seconds of the sampler's intervals by reason, and the lines by the first reason they give no clean window. */
    sampling: SamplingTally & { lines: Record<string, number> };
    screen?: {
        frames: number;
        status: string;
        regions: number;
        spellings: number;
        unbound: number;
    };
    tracks: Array<{ side: Seat; revision: string; seconds: number; clamped: number; verified: boolean }>;
    unavailable: string[];
    /** What of the sound was lost although somebody may speak there. A side that is silent is not in it. */
    unheard: UnheardSound[];
    hearings: Hearing[];
    /**
     * Lines without a channel, heard where the recorder wrote their words down, or else where their sound clearly is
     * (`guessSideFor`; `Hearing.channel` says which). They stand apart from `hearings`, because only a guess may read
     * them: no sample, no support of a name, no vote for a voice.
     */
    energyHearings: Hearing[];
}

const NOT_COMPARED: Readonly<Record<string, string>> = Object.freeze({
    "no preserved source or timed speech": "there is no saved sound, or the transcript has no times",
    "independent clock measurements required": "the clock of the sound was not measured",
    "missing local speech models": "the local speech models are not installed",
    "unknown physical channel layout": "it is not known which channel is the microphone",
    "unsupported recording format or duration": "the format or the length of the recording is not supported",
    "no installed identity encoder": "the local voice model is not installed",
    "mic detector returned deadline": "the microphone's sound took too long",
    "call detector returned deadline": "the call's sound took too long",
});

const NOT_COMPARED_TEXT = "The voices in the recording were not compared: ";

/** One entry of `RecordingReport.unavailable` as a person reads it. */
export function notCompared(reason: string): string {
    return `${NOT_COMPARED_TEXT}${NOT_COMPARED[reason] ?? reason}. Names there come without the sound.`;
}

/** The run warnings that `notCompared` wrote. */
export function isNotCompared(warning: string): boolean {
    return warning.startsWith(NOT_COMPARED_TEXT);
}

/** How a sound that no detector heard stands in `RecordingReport.unavailable`. */
export function unheardReason({ side, reason }: UnheardSound): string {
    return side ? `${side} detector returned ${reason}` : reason;
}

type Request = {
    measurements?: readonly PieceClockInput[];
    capture?: import("../diarization/RecordingCapture").RecordingCapture;
    /** Cut a line that a room speaker and a call speaker share (`words.cutLines`). */
    cutLines?: boolean;
    /** Use the voices an earlier run heard, and never listen: without them the recording gives none. */
    heardOnly?: boolean;
    opened: OpenedMeeting;
    inputs: SuggestInputs;
    engine: MeetingEngine;
    signal?: AbortSignal;
};
type LocalSource = SourceAudioPiece & { verified: boolean; until: number };

export async function decodeTrack({
    piece,
    seat,
    channel,
    signal,
    timing,
}: {
    piece: Pick<SourceAudioPiece, "sha256" | "sourceMeetingId" | "path" | "offsetMs">;
    seat: Seat;
    channel: 0 | 1;
    signal?: AbortSignal;
    timing?: { engine: MeetingEngine; measurements?: readonly PieceClockInput[] };
}) {
    const zeroSec = piece.offsetMs / 1000;
    const track = seat === "mic" ? "source-mic" : "source-call";
    const samples = await scope.measureAsync("decode.recording", () =>
        toFloat32AudioTrack(piece.path, { channel, maxSec: MAX_RECORDING_SEC, signal })
    );
    let clamped = 0;
    const sampleCount = samples.length;
    for (let i = 0; i < sampleCount; i++) {
        const value = samples[i]!;
        if (Math.abs(value) > 1) {
            samples[i] = Math.sign(value);
            clamped++;
        }
    }
    const origin = sourceClock({
        sourceRevision: piece.sha256,
        pieceId: piece.sourceMeetingId,
        presentationId: acousticDigest([piece.sha256, zeroSec]),
        sampleRate: rate,
        zeroSec,
        samples: samples.length,
    });
    let clock = origin;
    if (timing && (timing.measurements || timing.engine.requiresClockMeasurements)) {
        const matches = timing.measurements?.filter(
            (row) =>
                row.sourceRevision === origin.sourceRevision &&
                row.pieceId === origin.pieceId &&
                row.presentationId === origin.presentationId &&
                row.sampleRate === origin.sampleRate &&
                row.source === "source"
        );
        if (matches?.length !== 1) {
            throw new Error("Expected one matching clock measurement set for this piece");
        }
        const fit = timing.engine.fitClock(matches[0]!);
        if (
            fit.kind !== "ok" ||
            fit.value.covered.fromSample !== 0 ||
            fit.value.covered.toSample !== sampleCount ||
            Math.abs(fit.value.zeroSec - zeroSec) > 1 / rate
        ) {
            throw new Error("The measured clock does not cover this physical recording");
        }
        clock = fit.value;
    }
    const pcm = VerifiedPcm.take(samples, {
        sourceRevision: piece.sha256,
        pieceId: clock.pieceId,
        presentationId: clock.presentationId,
        track,
        channel,
        decodeOrigin: "container-origin-f32-16k/1",
        sampleRate: rate,
        fromSample: 0,
        clockMapId: clock.id,
    });

    return { pcm, clock, clamped, sampleCount };
}

/** The service derives the inputs from the approved local copy. No request can inject a
 * filesystem path or a proposed identity into this boundary.
 */
export class RecordingInputs {
    readonly alternatives = new Map<number, Hearing>();
    /** The grouping's pooled vector of every anonymous group, by `Hearing.group`. */
    readonly groupVoices = new Map<string, GroupVoiceRow>();
    /** The grouping's turns inside each line heard as several voices, by line index. */
    private readonly lineTurns = new Map<number, HeardTurn[]>();
    /** The lines that a room speaker and a call speaker share, with the main voice of each part on its own channel. */
    private readonly cuts = new Map<number, { cut: ChannelCut; mains: Array<MainVoice | undefined> }>();
    private readonly observations = new Map<number, { track: RecordingObservations; hearing: Hearing; file: string }>();
    readonly report: RecordingReport;

    private constructor(private readonly request: Request) {
        this.report = {
            detector: request.engine.diarizer.id,
            sampler: request.engine.sampler.id,
            sampling: { intervals: {}, excluded: {}, lines: {} },
            tracks: [],
            unavailable: [],
            unheard: [],
            hearings: [],
            energyHearings: [],
        };
    }

    /** The calibration of one stretch of the recording, read from the cached energy and the recorder's tags. */
    private async stretchCalibration(fromSec: number, toSec: number): Promise<ChannelCalibration | undefined> {
        const { opened } = this.request;
        const evidence = await opened.sourceEvidence();
        const energy =
            evidence?.audioPath &&
            readCachedChannelEnergy(
                join(opened.store.folder(opened.record.id), "evidence", "energy.bin"),
                evidence.audioPath
            );
        const { sourceLayout } = (await opened.linked()).source;
        return energy && evidence
            ? calibrateRange(energy, evidence.segments, { fromSec, toSec }, { sourceLayout })
            : undefined;
    }

    private lose(sound: UnheardSound) {
        this.report.unheard.push(sound);
        this.report.unavailable.push(unheardReason(sound));
    }

    private cutLines(micShare: NonNullable<AcousticShare["raw"]>): void {
        const { evidence, measuredLines } = this.request.inputs;
        for (const { index, text, startSec: fromSec, endSec: toSec } of measuredLines ?? []) {
            const cut = channelCut({ text, fromSec, toSec }, evidence?.segments ?? [], micShare);
            if (cut) {
                this.cuts.set(index, { cut, mains: [] });
            }
        }
    }

    /** Each line cut between the channels, in parts. */
    channelCuts(): ReadonlyMap<number, readonly HeardPart[]> {
        const lines = new Map(this.request.inputs.measuredLines?.map((line) => [line.index, line]));
        return new Map(
            [...this.cuts].map(([index, { cut, mains }]) => {
                const { startSec, endSec } = lines.get(index)!;
                const [first, second] = cut.sides;
                return [
                    index,
                    [
                        { side: first, fromSec: startSec, toSec: cut.atSec, fromWord: 0, main: mains[0] },
                        { side: second, fromSec: cut.atSec, toSec: endSec, fromWord: cut.fromWord, main: mains[1] },
                    ],
                ];
            })
        );
    }

    /** The channel to listen on for a line that `channelFor` leaves mixed. */
    private guessChannel(line: LineEvidence): { side: Seat; channel: GuessChannel } | undefined {
        return channelFor(line).side === "mixed"
            ? guessSideFor(line, channelWords(line, this.request.inputs.evidence?.segments ?? []))
            : undefined;
    }

    private countLine(reason: string, lines = 1) {
        const { lines: counts } = this.report.sampling;
        counts[reason] = (counts[reason] ?? 0) + lines;
    }
    static async prepare(request: Request) {
        const session = new RecordingInputs(request);
        await session.measure();
        return session;
    }

    private async measure() {
        const { opened, inputs, engine, signal } = this.request;
        signal?.throwIfAborted();
        const audio = recordSourceAudio(inputs.record);
        const { unavailable } = this.report;
        if (!audio || !inputs.measuredLines?.length) {
            unavailable.push("no preserved source or timed speech");
            return;
        }
        if (engine.requiresClockMeasurements && !this.request.measurements?.length) {
            unavailable.push("independent clock measurements required");
            return;
        }
        if (
            engine.diarizer.needsProjection &&
            (!existsSync(EMBEDDING_MODEL.file) || !existsSync(SEGMENTATION_MODEL.file))
        ) {
            this.lose({ reason: "missing local speech models" });
            return;
        }
        const kept = KeptDetections.of(opened.store.folder(opened.record.id));
        if (this.request.heardOnly && engine.diarizer.needsProjection && !kept.exists()) {
            this.lose({ reason: NOT_HEARD });
            return;
        }
        const { calibration, share } = await opened.energy();
        if (this.request.cutLines && share?.raw) {
            this.cutLines(share.raw);
        }

        const layout = calibration?.layout ?? inputs.record.evidence?.channels?.layout;
        const verified = layout !== undefined && layout !== "unknown";
        this.report.layout = layout;
        const lineKeys = voiceLineKeys(inputs.meeting);
        const measured = new Map(inputs.measuredLines.map((row) => [row.index, row]));
        const pieces = audio.pieces ?? [{ ...audio, offsetMs: 0, layout }];
        let seconds = 0;
        for (const [index, piece] of pieces.entries()) {
            signal?.throwIfAborted();
            const until = (pieces[index + 1]?.offsetMs ?? Infinity) / 1000;
            let pieceLayout = piece.layout;
            let pieceVerified = audio.pieces ? true : verified;
            if ((!pieceLayout || pieceLayout === "unknown") && audio.pieces) {
                // A joined piece without its own order passes the whole recording's check on its own stretch.
                pieceLayout = (await this.stretchCalibration(piece.offsetMs / 1000, until))?.layout;
                pieceVerified = false;
            }
            if (!pieceLayout || pieceLayout === "unknown") {
                unavailable.push("unknown physical channel layout");
                this.countLine(
                    "no-layout",
                    inputs.measuredLines.filter((l) => l.startSec >= piece.offsetMs / 1000 && l.endSec <= until).length
                );
                continue;
            }
            const bound = { ...piece, until, verified: pieceVerified };
            let stage = "probe";
            try {
                const probe = await probeAudio(piece.path, { signal });
                seconds += probe.durationSec;
                if (probe.channels !== 2 || probe.tracks !== 1 || !probe.durationSec || seconds > MAX_RECORDING_SEC) {
                    this.lose({ reason: "unsupported recording format or duration" });
                    continue;
                }
                stage = "hash";
                if ((await sha256FileAsync(piece.path, { signal })) !== piece.sha256) {
                    throw new Error("Unverified recording");
                }
                const opposite = new Map<number, NonNullable<Hearing["opposite"]>>();
                const start = this.report.hearings.length;
                const activity: Partial<Record<Seat, SideActivity>> = {};
                for (const seat of ["mic", "call"] as const) {
                    const channel = channelForSeat({ seat, layout: pieceLayout });
                    if (channel !== undefined) {
                        stage = seat;
                        activity[seat] = await this.measureChannel({ piece: bound, seat, channel, opposite });
                    }
                }
                for (const [index, status] of opposite) {
                    const alt = this.alternatives.get(index);
                    if (alt) {
                        alt.opposite = status;
                    }
                }
                for (const row of this.report.hearings.slice(start)) {
                    const status = opposite.get(row.index);
                    if (status) {
                        row.opposite = status;
                    }
                    const key = lineKeys[row.index],
                        line = measured.get(row.index);
                    const channel = line && channelFor(line);
                    const physical = channelForSeat({ seat: row.side, layout: pieceLayout });
                    const before =
                        physical === undefined
                            ? "no-physical-channel"
                            : this.request.measurements
                              ? "measured-clock"
                              : undefined;
                    const refusalAt = (other: Hearing["opposite"]) =>
                        other !== "clear"
                            ? `opposite-${other ?? "unmeasured"}`
                            : !key || !line
                              ? "no-line-key"
                              : line.tie
                                ? "tie"
                                : !channel?.strong
                                  ? "weak-channel"
                                  : channel.source !== "both"
                                    ? `channel-${channel.source}`
                                    : channel.side !== row.side
                                      ? "channel-side"
                                      : row.side === "mic" && !(line.echoOfCall !== undefined && line.echoOfCall <= 0.1)
                                        ? "echo-of-call"
                                        : undefined;
                    const after = refusalAt(status);
                    const otherRefusal = before ?? after;
                    if (otherRefusal) {
                        row.otherRefusal = otherRefusal;
                    }

                    const offered = !row.window
                        ? `whole-${row.notWhole ?? "unknown"}`
                        : offersAnotherVoice(row)
                          ? "stretch-not-main"
                          : refusalAt(oppositeOfSample(row, activity[row.side === "mic" ? "call" : "mic"]));
                    const refused = before ?? offered;
                    this.countLine(refused ?? "clean-window");
                    if (!refused && physical !== undefined && key && row.window) {
                        row.cleanWindow = sampleProof(row, row.window, {
                            sourceSha: piece.sha256,
                            lineKey: key,
                            channel: physical,
                        });
                    }
                }
                if ((await sha256FileAsync(piece.path, { signal })) !== piece.sha256) {
                    throw new Error("Recording changed");
                }
            } catch (error) {
                signal?.throwIfAborted();
                logger.warn({ error, stage, meeting: opened.record.id }, "meeting recording analysis stopped");
                this.observations.clear();
                this.alternatives.clear();
                this.groupVoices.clear();
                this.lineTurns.clear();
                this.cuts.clear();
                this.report.hearings = [];
                this.report.energyHearings = [];
                this.report.tracks = [];
                this.lose({
                    reason:
                        error instanceof AudioDecodeStalledError
                            ? "deadline"
                            : `source unreadable or changed during ${stage} (${error instanceof Error ? error.name : "unknown"})`,
                });
                return;
            }
        }
        this.report.hearings.sort((a, b) => a.index - b.index);
        this.report.energyHearings.sort((a, b) => a.index - b.index);
        const named = earNamedVoices({
            assignments: inputs.record.speakers.assignments,
            hearings: this.report.hearings,
            transcript: inputs.meeting.transcript,
            merges: opened.peopleMerges,
        });
        for (const row of this.report.hearings) {
            const person = row.main && named.get(row.main.group);
            if (person) {
                row.earNamed = person;
            }
        }
        this.report.groupVoices = this.groupVoices.size;
    }

    private async measureChannel({
        piece,
        seat,
        channel,
        opposite,
    }: {
        piece: LocalSource;
        seat: Seat;
        channel: 0 | 1;
        opposite: Map<number, NonNullable<Hearing["opposite"]>>;
    }): Promise<SideActivity | undefined> {
        const { engine, inputs, signal } = this.request;
        const zeroSec = piece.offsetMs / 1000;
        const inPiece = inputs.measuredLines!.filter((line) => line.startSec >= zeroSec && line.endSec <= piece.until);
        const lines = inPiece.filter((line) => channelFor(line).side === seat);
        const guessed = inPiece.flatMap((line) => {
            const chosen = this.guessChannel(line);
            return chosen?.side === seat ? [{ line, channel: chosen.channel }] : [];
        });
        // A side with no line of its own is still the other side's opposite. Without its turns, every line of a
        // meeting that one side alone spoke in stays "opposite-unmeasured" and offers no clean window.
        if (!inPiece.length) {
            return undefined;
        }
        const { clock, pcm, clamped, sampleCount } = await decodeTrack({
            piece,
            seat,
            channel,
            signal,
            timing: { engine, measurements: this.request.measurements },
        });
        const capture = engine.diarizer.needsProjection
            ? []
            : lines.flatMap((line) => {
                  const span = transcriptToSamples(clock, { fromSec: line.startSec, toSec: line.endSec });
                  return span && line.liveVoiceId !== undefined ? [{ ...span, group: String(line.liveVoiceId) }] : [];
              });
        const models = { embedding: EMBEDDING_MODEL.file, segmentation: SEGMENTATION_MODEL.file };
        const route = await scope
            .measureAsync("detect.recording", () =>
                engine.detectRoute({
                    request: {
                        pcm,
                        models,
                        lines: capture,
                        bounds: voiceBounds(inputs.record.seats, seat, mergeMatcher(this.request.opened.peopleMerges)),
                        timeoutMs: detectLimitMs(sampleCount / rate),
                        capture: this.request.capture,
                        kept: KeptDetections.of(this.request.opened.store.folder(this.request.opened.record.id)),
                        heardOnly: this.request.heardOnly,
                    },
                    signal,
                })
            )
            .catch((error) => {
                signal?.throwIfAborted();
                if (error instanceof Error && error.message.startsWith("Turn comparison unavailable:")) {
                    const reason = error.message.slice("Turn comparison unavailable: ".length);
                    if (reason === "silence" || reason === "none-observed") {
                        this.report.unavailable.push(`${seat} detector returned ${reason}`);
                    } else {
                        this.lose({ side: seat, reason });
                    }
                    return undefined;
                }
                throw error;
            });
        if (!route) {
            this.countLine("no-detector-result", lines.length);
            return undefined;
        }
        const observation = new RecordingObservations({
            pcm,
            clock,
            route,
            seat,
            verified: piece.verified && engine.diarizer.needsProjection,
        });
        const activityAt = observation.activity();
        const echoes = (line: LineEvidence) =>
            seat === "mic" && ((line.echoOfCall ?? 0) >= 0.5 || (line.echo ?? 0) >= 0.5);
        for (const line of inputs.measuredLines!) {
            if (channelFor(line).side === seat || line.startSec < zeroSec || line.endSec > piece.until) {
                continue;
            }
            if (
                inputs.record.seats &&
                inputs.record.participants.length === 2 &&
                channelFor(line).side === "mixed" &&
                engine.channel.alternative?.(line) === seat
            ) {
                const alternate = observation.observe(
                    { index: line.index, fromSec: line.startSec, toSec: line.endSec },
                    engine.sampler,
                    echoes(line)
                );
                if (alternate?.verified) {
                    this.alternatives.set(line.index, alternate);
                }
                continue;
            }
            const activity = activityAt({ fromSec: line.startSec, toSec: line.endSec });
            if (activity) {
                opposite.set(line.index, activity);
            }
        }
        for (const { line, channel } of guessed) {
            const span = { index: line.index, fromSec: line.startSec, toSec: line.endSec };
            const hearing = observation.observe(span, engine.sampler, echoes(line));
            if (hearing) {
                const { window: _window, wholeVoice: _whole, ...heard } = hearing;
                this.report.energyHearings.push({ ...heard, channel });
            }
        }

        for (const [index, parts] of this.channelCuts()) {
            for (const [at, { side, fromSec, toSec }] of parts.entries()) {
                if (side === seat && parts[0]!.fromSec >= zeroSec && parts[1]!.toSec <= piece.until) {
                    // The sound of a part is on its own channel, so the echo of the whole line says nothing about it.
                    this.cuts.get(index)!.mains[at] = observation.observe(
                        { index, fromSec, toSec },
                        engine.sampler,
                        false
                    )?.main;
                }
            }
        }

        for (const voice of lines.length ? observation.groupVoices() : []) {
            this.groupVoices.set(voice.group, voice);
        }

        this.report.tracks.push({
            side: seat,
            revision: observation.revision,
            seconds: sampleCount / rate,
            clamped,
            verified: piece.verified,
        });
        using _selection = scope.section("select.recording");
        for (const line of lines) {
            const hearing = observation.observe(
                { index: line.index, fromSec: line.startSec, toSec: line.endSec },
                engine.sampler,
                echoes(line),
                this.report.sampling
            );
            if (!hearing) {
                this.countLine("outside-track");
                continue;
            }
            this.report.hearings.push(hearing);
            if (hearing.verified && (hearing.kind === "multiple" || hearing.kind === "overlap")) {
                this.lineTurns.set(
                    line.index,
                    observation.turnsIn({ index: line.index, fromSec: line.startSec, toSec: line.endSec })
                );
            }
            if (inputs.record.project && hearing.verified && hearing.kind === "single") {
                this.observations.set(line.index, { track: observation, hearing, file: piece.path });
            }
        }

        return activityAt;
    }

    /**
     * The anonymous voice groups with the grouping's vectors, the group of each line heard as one voice, the turns of
     * each line heard as several voices, how much the one voice of a line speaks in it, and the main voice of each line
     * without a group of its own. A line whose
     * channel is chosen for a guess only has a main voice and never a group.
     */
    voiceGroups(): {
        voices: ReadonlyMap<string, GroupVoiceRow>;
        lines: ReadonlyMap<number, string>;
        turns: ReadonlyMap<number, readonly HeardTurn[]>;
        mains: ReadonlyMap<number, LentVoice>;
        own: ReadonlyMap<number, MainVoice>;
    } {
        return {
            voices: this.groupVoices,
            turns: this.lineTurns,
            lines: new Map(
                this.report.hearings.flatMap((row) =>
                    row.group === undefined ? [] : [[row.index, row.group] as const]
                )
            ),
            own: new Map(
                this.report.hearings.flatMap((row) =>
                    row.group !== undefined && row.main ? [[row.index, row.main] as const] : []
                )
            ),
            mains: new Map([
                ...this.report.hearings.flatMap((row) =>
                    row.group === undefined && row.main && lendsItsName(row.main)
                        ? [[row.index, row.main] as const]
                        : []
                ),
                ...this.report.energyHearings.flatMap((row) =>
                    row.main && lendsItsName(row.main)
                        ? [[row.index, { ...row.main, channel: row.channel }] as const]
                        : []
                ),
            ]),
        };
    }

    /** Frees the decoded sound. The groups, the hearings and the cuts stay; no line gives a vector after this. */
    releaseSound(): void {
        this.observations.clear();
    }

    async labelReader() {
        const { opened, engine, signal } = this.request;
        if (!this.observations.size) {
            return async () => [];
        }
        const encoder = engine.embedding.open();
        if (encoder.kind !== "ok") {
            this.report.unavailable.push("no installed identity encoder");
            return async () => [];
        }
        const evidence: SamplingEvidence = {
            encoder: encoder.value,
            requestFor: (line, slice) => {
                const row = this.observations.get(line.index);
                if (
                    !row ||
                    row.file !== slice.path ||
                    row.hearing.side !== line.seat ||
                    row.hearing.fromSec !== line.fromSec ||
                    row.hearing.toSec !== line.toSec
                ) {
                    return undefined;
                }
                const input = row.track.input(line, false);
                return input ? { input, clock: row.track.clock } : undefined;
            },
        };
        return engine.recordingReader({ sound: await opened.sound(), evidence, signal });
    }
}
