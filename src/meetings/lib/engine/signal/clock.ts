import { acousticDigest, type PhysicalSpan, validPhysicalSpan } from "./VerifiedPcm";

export type ClockBinding = "fixed-offset" | "piece-drift";

interface ClockMarker {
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

const modelOf = {
    "fixed-offset": (first: ClockMarker, last: ClockMarker, sampleRate: number) => {
        const secPerSample = 1 / sampleRate;
        // The midpoint of the two measured offsets is the fixed model's estimate.
        const firstZero = first.transcriptSec - first.sample * secPerSample;
        const lastZero = last.transcriptSec - last.sample * secPerSample;
        return { zeroSec: (firstZero + lastZero) / 2, secPerSample };
    },
    "piece-drift": (first: ClockMarker, last: ClockMarker) => {
        const secPerSample = (last.transcriptSec - first.transcriptSec) / (last.sample - first.sample);
        return { zeroSec: first.transcriptSec - first.sample * secPerSample, secPerSample };
    },
} satisfies Record<
    ClockBinding,
    (
        first: ClockMarker,
        last: ClockMarker,
        sampleRate: number
    ) => {
        zeroSec: number;
        secPerSample: number;
    }
>;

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
    const { zeroSec, secPerSample } = modelOf[binding](first, last, sampleRate);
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
