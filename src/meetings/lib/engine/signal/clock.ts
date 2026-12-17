import { defineMeetingPart } from "../modes/defineMeetingPart";
import { FixedOffsetClock } from "./FixedOffsetClock";
import { PieceDriftClock } from "./PieceDriftClock";
import { acousticDigest, type PhysicalSpan, validPhysicalSpan } from "./VerifiedPcm";

const factories = { "fixed-offset": () => new FixedOffsetClock(), "piece-drift": () => new PieceDriftClock() };
export type ClockBinding = keyof typeof factories;
export const clocks = defineMeetingPart<ClockModel>()(factories);

export interface ClockMarker {
    readonly sample: number;
    readonly transcriptSec: number;
}

export interface PieceClockInput {
    readonly sourceRevision: string;
    readonly pieceId: string;
    readonly presentationId: string;
    readonly source: "source" | "measured" | "stamp";
    readonly sampleRate: number;
    readonly markers: readonly ClockMarker[];
    /** Declared acceptance tolerance for these measurements, in transcript seconds. */
    readonly maxErrorSec: number;
}

export interface PieceClockMap {
    readonly id: string;
    readonly binding: ClockBinding;
    readonly sourceRevision: string;
    readonly source: "source" | "measured";
    readonly pieceId: string;
    readonly presentationId: string;
    readonly sampleRate: number;
    readonly zeroSec: number;
    readonly secPerSample: number;
    readonly covered: PhysicalSpan;
    readonly maxResidualSec: number;
}

export interface TranscriptSpan {
    readonly fromSec: number;
    readonly toSec: number;
}

type ClockFit = { kind: "ok"; value: PieceClockMap } | { kind: "unavailable"; reason: string };

export interface ClockEndpoints {
    first: ClockMarker;
    last: ClockMarker;
    sampleRate: number;
}
export interface ClockModel {
    readonly needsMeasurements: boolean;
    fit(endpoints: ClockEndpoints): { zeroSec: number; secPerSample: number };
}

/** A separate measurement inside the interval verifies the fit made from its endpoints. */
export function fitPieceClock(binding: ClockBinding, input: PieceClockInput): ClockFit {
    const { pieceId, presentationId, source, sourceRevision, sampleRate, markers, maxErrorSec } = input;
    if (source !== "source" && source !== "measured") {
        return { kind: "unavailable", reason: "A stamped piece has no sample clock proof" };
    }

    if (
        !/^[0-9a-f]{64}$/.test(sourceRevision) ||
        !pieceId ||
        !presentationId ||
        !Number.isSafeInteger(sampleRate) ||
        sampleRate <= 0 ||
        !Number.isFinite(maxErrorSec) ||
        maxErrorSec < 0 ||
        markers.length < 3 ||
        Array.from(markers).some((marker) => !marker) ||
        markers.some(({ sample, transcriptSec }, index) => {
            const previous = markers[index - 1];
            return (
                !Number.isSafeInteger(sample) ||
                sample < 0 ||
                !Number.isFinite(transcriptSec) ||
                (previous !== undefined && (sample <= previous.sample || transcriptSec <= previous.transcriptSec))
            );
        })
    ) {
        return { kind: "unavailable", reason: "Missing or misordered piece-clock measurements" };
    }

    const first = markers[0]!;
    const last = markers[markers.length - 1]!;
    const { zeroSec, secPerSample } = clocks.create(binding).fit({ first, last, sampleRate });
    const maxResidualSec = markers.reduce(
        (max, { sample, transcriptSec }) => Math.max(max, Math.abs(zeroSec + sample * secPerSample - transcriptSec)),
        0
    );
    if (!Number.isFinite(maxResidualSec) || !(secPerSample > 0) || maxResidualSec > maxErrorSec + 1e-10) {
        return { kind: "unavailable", reason: "Piece clock did not predict the measured marks" };
    }

    return {
        kind: "ok",
        value: Object.freeze({
            id: acousticDigest([
                "piece-clock/1",
                binding,
                pieceId,
                presentationId,
                source,
                sourceRevision,
                sampleRate,
                markers.map(({ sample, transcriptSec }) => [sample, transcriptSec]),
                maxErrorSec,
            ]),
            binding,
            source,
            sourceRevision,
            pieceId,
            presentationId,
            sampleRate,
            zeroSec,
            secPerSample,
            maxResidualSec,
            covered: Object.freeze({ fromSample: first.sample, toSample: last.sample }),
        }),
    };
}

/** A preserved source is already on its presentation clock. Do not invent independent drift measurements. */
export function sourceClock(
    input: Pick<PieceClockMap, "sourceRevision" | "pieceId" | "presentationId" | "zeroSec" | "sampleRate"> & {
        samples: number;
    }
): PieceClockMap {
    const { samples, ...origin } = input;
    if (
        !Number.isSafeInteger(samples) ||
        samples <= 0 ||
        !Number.isSafeInteger(origin.sampleRate) ||
        origin.sampleRate <= 0 ||
        !Number.isFinite(origin.zeroSec) ||
        !origin.pieceId ||
        !origin.presentationId ||
        !/^[a-f0-9]{64}$/.test(origin.sourceRevision)
    ) {
        throw new Error("Invalid recording clock");
    }
    return Object.freeze({
        ...origin,
        id: acousticDigest([
            "source-clock/1",
            origin.sourceRevision,
            origin.pieceId,
            origin.presentationId,
            origin.zeroSec,
            origin.sampleRate,
            samples,
        ]),
        binding: "fixed-offset",
        source: "source",
        secPerSample: 1 / origin.sampleRate,
        maxResidualSec: 0,
        covered: Object.freeze({ fromSample: 0, toSample: samples }),
    });
}

export function transcriptToSamples(map: PieceClockMap, span: TranscriptSpan): PhysicalSpan | undefined {
    const { zeroSec, secPerSample, covered } = map;
    const from = (span.fromSec - zeroSec) / secPerSample;
    const to = (span.toSec - zeroSec) / secPerSample;
    // Snap only floating-point roundoff at an integral sample before enforcing half-open bounds.
    const epsilon = 1e-7;
    const fromSample = Math.ceil(from - epsilon);
    const toSample = Math.ceil(to - epsilon);
    const candidate = { fromSample, toSample };
    if (from < covered.fromSample - epsilon || to > covered.toSample + epsilon || !validPhysicalSpan(candidate)) {
        return undefined;
    }

    return candidate;
}
