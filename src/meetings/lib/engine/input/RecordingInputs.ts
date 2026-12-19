import { existsSync } from "node:fs";

import { EMBEDDING_MODEL, SEGMENTATION_MODEL } from "@genesiscz/utils/ai/local/runtimes/sherpa/models";
import { toFloat32AudioTrack } from "@genesiscz/utils/audio/converter";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import type { SourceAudioPiece } from "@genesiscz/utils/meetings/record";
import { type MeetingSeats, roomSeatNames } from "@genesiscz/utils/meetings/seats";
import { voiceLineKeys } from "@genesiscz/utils/meetings/voice-library";
import { profiler } from "@genesiscz/utils/profile";
import { probeAudio } from "../../audio";
import type { OpenedMeeting } from "../../opened-meeting";
import type { Seat } from "../../sound";
import { recordSourceAudio } from "../../source-audio";
import { channelFor } from "../../speaker-eligibility";
import type { SamplingEvidence } from "../../speaker-labels/voice";
import type { SuggestInputs } from "../../suggest";
import type { VoiceBounds } from "../diarization/VoiceLinker";
import { windowKey } from "../learning/material";
import type { MeetingEngine } from "../MeetingEngine";
import { MAX_RECORDING_SEC } from "../signal/ChannelEvidence";
import { channelForSeat } from "../signal/channel";
import { type PieceClockInput, sourceClock, transcriptToSamples } from "../signal/clock";
import { acousticDigest, VerifiedPcm } from "../signal/VerifiedPcm";
import { type Hearing, RecordingObservations, type SamplingTally } from "./RecordingObservations";

const scope = profiler.scope("meetings-parts");
const rate = 16000;

/** The people the record seats on one side, plus one spare voice. No bound when the record seats nobody there. */
export function voiceBounds(seats: MeetingSeats | undefined, seat: Seat): VoiceBounds | undefined {
    const people = seat === "mic" ? roomSeatNames(seats).length : new Set(seats?.remote.map((row) => row.name)).size;
    return people ? { maxVoices: people + 1 } : undefined;
}

/** Machine-only measurements. No paths, transcript text, voices or sample vectors in the report. */
export interface RecordingReport {
    layout?: import("@genesiscz/utils/meetings/energy").ChannelLayout;
    detector: string;
    sampler: string;
    profiles?: {
        policy: string;
        eligible: number;
        excluded: number;
        /** Library samples left out, by reason (`RecordingProfiles` names why a proof is missing). */
        excludedBy?: Record<string, number>;
        cleanWindows: number;
        voiceLabels: number;
    };
    /** Seconds of the sampler's intervals by reason, and the lines by the first reason they give no clean window. */
    sampling: SamplingTally & { lines: Record<string, number> };
    screen?: {
        frames: number;
        cues: number;
        bounded: number;
        status: string;
        regions: number;
        spellings: number;
        unbound: number;
    };
    tracks: Array<{ side: Seat; revision: string; seconds: number; clamped: number; verified: boolean }>;
    unavailable: string[];
    hearings: Hearing[];
}

type Request = {
    measurements?: readonly PieceClockInput[];
    capture?: import("../diarization/RecordingCapture").RecordingCapture;
    opened: OpenedMeeting;
    inputs: SuggestInputs;
    engine: MeetingEngine;
    signal?: AbortSignal;
};
type LocalSource = SourceAudioPiece & { verified: boolean; until: number };

export async function decodeTrack(
    piece: Pick<SourceAudioPiece, "sha256" | "sourceMeetingId" | "path" | "offsetMs">,
    seat: Seat,
    channel: 0 | 1,
    signal?: AbortSignal,
    timing?: { engine: MeetingEngine; measurements?: readonly PieceClockInput[] }
) {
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
    private readonly observations = new Map<number, { track: RecordingObservations; hearing: Hearing; file: string }>();
    readonly report: RecordingReport;

    private constructor(private readonly request: Request) {
        this.report = {
            detector: request.engine.diarizer.id,
            sampler: request.engine.sampler.id,
            sampling: { intervals: {}, excluded: {}, lines: {} },
            tracks: [],
            unavailable: [],
            hearings: [],
        };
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
            unavailable.push("missing local speech models");
            return;
        }
        const calibration = (await opened.energy()).calibration;
        let layout = calibration?.layout ?? inputs.record.evidence?.channels?.layout;
        const verified = layout !== undefined && layout !== "unknown";
        this.report.layout = layout;
        if (!verified && calibration && calibration.segments.mic >= 20 && !calibration.segments.system) {
            // The source order can support an anonymous listening lead only.
            const declared = (await opened.linked()).source.sourceLayout;
            const left = calibration.micMedian;
            if (declared && left !== undefined && (declared === "left-mic" ? left >= 0.9 : left <= 0.1)) {
                layout = declared;
            }
        }
        const lineKeys = voiceLineKeys(inputs.meeting);
        const measured = new Map(inputs.measuredLines.map((row) => [row.index, row]));
        const pieces = audio.pieces ?? [{ ...audio, offsetMs: 0, layout }];
        let seconds = 0;
        for (const [index, piece] of pieces.entries()) {
            signal?.throwIfAborted();
            const until = (pieces[index + 1]?.offsetMs ?? Infinity) / 1000;
            if (!piece.layout || piece.layout === "unknown") {
                unavailable.push("unknown physical channel layout");
                this.countLine(
                    "no-layout",
                    inputs.measuredLines.filter((l) => l.startSec >= piece.offsetMs / 1000 && l.endSec <= until).length
                );
                continue;
            }
            const bound = { ...piece, until, verified: audio.pieces ? true : verified };
            let stage = "probe";
            try {
                const probe = await probeAudio(piece.path, { signal });
                seconds += probe.durationSec;
                if (probe.channels !== 2 || probe.tracks !== 1 || !probe.durationSec || seconds > MAX_RECORDING_SEC) {
                    unavailable.push("unsupported recording format or duration");
                    continue;
                }
                stage = "hash";
                if ((await sha256FileAsync(piece.path, { signal })) !== piece.sha256) {
                    throw new Error("Unverified recording");
                }
                const opposite = new Map<number, NonNullable<Hearing["opposite"]>>();
                const start = this.report.hearings.length;
                for (const seat of ["mic", "call"] as const) {
                    const channel = channelForSeat({ seat, layout: piece.layout });
                    if (channel !== undefined) {
                        stage = seat;
                        await this.measureChannel(bound, seat, channel, opposite);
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
                    const physical = channelForSeat({ seat: row.side, layout: piece.layout });
                    const refused =
                        physical === undefined
                            ? "no-physical-channel"
                            : this.request.measurements
                              ? "measured-clock"
                              : !row.wholeVoice
                                ? `whole-${row.notWhole ?? "unknown"}`
                                : status !== "clear"
                                  ? `opposite-${status ?? "unmeasured"}`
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
                                            : row.side === "mic" &&
                                                !(line.echoOfCall !== undefined && line.echoOfCall <= 0.1)
                                              ? "echo-of-call"
                                              : undefined;
                    this.countLine(refused ?? "clean-window");
                    if (!refused && physical !== undefined && key) {
                        row.cleanWindow = windowKey(
                            {
                                ...row,
                                seat: row.side,
                                track: row.side === "mic" ? "source-mic" : "source-call",
                                sourceSha: piece.sha256,
                            },
                            key,
                            physical
                        );
                    }
                }
                if ((await sha256FileAsync(piece.path, { signal })) !== piece.sha256) {
                    throw new Error("Recording changed");
                }
            } catch (error) {
                signal?.throwIfAborted();
                this.observations.clear();
                this.alternatives.clear();
                this.report.hearings = [];
                this.report.tracks = [];
                unavailable.push(
                    `source unreadable or changed during ${stage} (${error instanceof Error ? error.name : "unknown"})`
                );
                return;
            }
        }
        this.report.hearings.sort((a, b) => a.index - b.index);
    }

    private async measureChannel(
        piece: LocalSource,
        seat: Seat,
        channel: 0 | 1,
        opposite: Map<number, NonNullable<Hearing["opposite"]>>
    ) {
        const { engine, inputs, signal } = this.request;
        const zeroSec = piece.offsetMs / 1000;
        const lines = inputs.measuredLines!.filter(
            (line) => line.startSec >= zeroSec && line.endSec <= piece.until && channelFor(line).side === seat
        );
        if (!lines.length) {
            return;
        }
        const { clock, pcm, clamped, sampleCount } = await decodeTrack(piece, seat, channel, signal, {
            engine,
            measurements: this.request.measurements,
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
                        bounds: voiceBounds(inputs.record.seats, seat),
                        timeoutMs: 240000,
                        capture: this.request.capture,
                    },
                    signal,
                })
            )
            .catch((error) => {
                signal?.throwIfAborted();
                if (error instanceof Error && error.message.startsWith("Turn comparison unavailable:")) {
                    this.report.unavailable.push(
                        `${seat} detector returned ${error.message.slice("Turn comparison unavailable: ".length)}`
                    );
                    return undefined;
                }
                throw error;
            });
        if (!route) {
            this.countLine("no-detector-result", lines.length);
            return;
        }
        const observation = new RecordingObservations({
            pcm,
            clock,
            route,
            seat,
            verified: piece.verified && engine.diarizer.needsProjection,
        });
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
                    seat === "mic" && ((line.echoOfCall ?? 0) >= 0.5 || (line.echo ?? 0) >= 0.5)
                );
                if (alternate?.verified) {
                    this.alternatives.set(line.index, alternate);
                }
                continue;
            }
            const activity = observation.activityAt({ fromSec: line.startSec, toSec: line.endSec });
            if (activity) {
                opposite.set(line.index, activity);
            }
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
            const echo = seat === "mic" && ((line.echoOfCall ?? 0) >= 0.5 || (line.echo ?? 0) >= 0.5);
            const hearing = observation.observe(
                { index: line.index, fromSec: line.startSec, toSec: line.endSec },
                engine.sampler,
                echo,
                this.report.sampling
            );
            if (!hearing) {
                this.countLine("outside-track");
                continue;
            }
            this.report.hearings.push(hearing);
            if (inputs.record.project && hearing.verified && hearing.kind === "single") {
                this.observations.set(line.index, { track: observation, hearing, file: piece.path });
            }
        }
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
