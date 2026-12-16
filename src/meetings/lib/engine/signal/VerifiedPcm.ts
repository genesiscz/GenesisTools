import { createHash } from "node:crypto";
import { SafeJSON } from "@genesiscz/utils/json";
import type { TrackKind } from "../../sound";

/** Half-open bounds in one decoded track's physical sample clock. */
export interface PhysicalSpan {
    readonly fromSample: number;
    readonly toSample: number;
}

export interface PcmOrigin {
    /** SHA-256 of the original recording bytes. */
    readonly sourceRevision: string;
    readonly pieceId: string;
    readonly presentationId?: string;
    readonly track: TrackKind;
    readonly channel: 0 | 1;
    readonly decodeOrigin: string;
    readonly sampleRate: number;
    readonly fromSample: number;
    readonly clockMapId: string;
}

export interface PhysicalAddress extends PcmOrigin, PhysicalSpan {
    readonly presentationId: string;
    /** Identical copies and repeated presentations of the same physical channel share this ID. */
    readonly lineageId: string;
    readonly pcmDigest: string;
}

export function validPhysicalSpan({ fromSample, toSample }: PhysicalSpan): boolean {
    return (
        Number.isSafeInteger(fromSample) && fromSample >= 0 && Number.isSafeInteger(toSample) && toSample > fromSample
    );
}

export function containsSamples(outer: PhysicalSpan, inner: PhysicalSpan): boolean {
    return validPhysicalSpan(inner) && outer.fromSample <= inner.fromSample && inner.toSample <= outer.toSample;
}

export function pcmDigest(samples: Float32Array): string {
    return createHash("sha256").update(samples).digest("hex");
}

export function acousticDigest(value: readonly unknown[]): string {
    return createHash("sha256").update(SafeJSON.stringify(value)).digest("hex");
}

/** A comparison arm cannot mutate the bytes that another reader is offered. */
export class VerifiedPcm {
    readonly address: PhysicalAddress;
    readonly #samples: Float32Array;

    private constructor(samples: Float32Array, origin: PcmOrigin) {
        this.#samples = samples;
        this.address = Object.freeze({
            ...origin,
            presentationId: origin.presentationId ?? origin.pieceId,
            toSample: origin.fromSample + samples.length,
            pcmDigest: pcmDigest(samples),
            lineageId: acousticDigest(["recording-channel/1", origin.sourceRevision, origin.channel]),
        });
        Object.freeze(this);
    }

    static create(samples: Float32Array, origin: PcmOrigin): VerifiedPcm {
        if (
            !/^[0-9a-f]{64}$/.test(origin.sourceRevision) ||
            !origin.pieceId ||
            origin.presentationId === "" ||
            !origin.clockMapId ||
            !origin.decodeOrigin ||
            (origin.channel !== 0 && origin.channel !== 1) ||
            !Number.isSafeInteger(origin.sampleRate) ||
            origin.sampleRate <= 0 ||
            !validPhysicalSpan({ fromSample: origin.fromSample, toSample: origin.fromSample + samples.length })
        ) {
            throw new RangeError("Invalid physical PCM origin");
        }

        const privateSamples = new Float32Array(samples);
        if (!privateSamples.every(Number.isFinite)) {
            throw new RangeError("Physical PCM contains non-finite samples");
        }

        return new VerifiedPcm(privateSamples, origin);
    }

    copySamples(span: PhysicalSpan = this.address): Float32Array {
        if (!containsSamples(this.address, span)) {
            throw new RangeError("PCM span lies outside the verified samples");
        }

        return this.#samples.slice(span.fromSample - this.address.fromSample, span.toSample - this.address.fromSample);
    }
}
