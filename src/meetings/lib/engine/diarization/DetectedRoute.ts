import type { VoiceSamplingInput } from "../sampling/VoiceSampler";
import { acousticDigest, containsSamples, type PhysicalSpan, pcmDigest, type VerifiedPcm } from "../signal/VerifiedPcm";
import type { Diarizer, TurnRequest, TurnVoice } from "./Diarizer";
import { type AnonymousTurn, capturedTurns, type TurnResult } from "./turns";

/** Projection and sampling consume one successful detection on exactly one physical route. */
export class DetectedRoute {
    private readonly digest: string;

    private constructor(
        readonly backend: string,
        private readonly pcm: VerifiedPcm,
        readonly result: Extract<TurnResult, { kind: "ok" }>,
        readonly overlapWarnings: readonly PhysicalSpan[],
        readonly embeddingDigest?: string,
        /** The pooled vector of each final voice that has turns, when the diarizer returns them. */
        readonly voices: readonly TurnVoice[] = []
    ) {
        this.digest = acousticDigest(["detected-route/1", backend, pcm.address, result.turns]);
    }

    static async detect(diarizer: Diarizer, request: TurnRequest, signal?: AbortSignal) {
        const signals = [signal, request.signal].filter((s): s is AbortSignal => s !== undefined);
        const combined = AbortSignal.any(signals);
        const result = await diarizer.detect({ ...request, signal: combined });
        // A backend can answer after the caller gave up; its result must not become a route.
        combined.throwIfAborted();
        if (result.kind !== "ok") {
            throw new Error(`Turn comparison unavailable: ${result.reason}`);
        }
        if (
            result.pcmDigest !== request.pcm.address.pcmDigest ||
            (result.runtime && result.runtime.backend !== diarizer.id)
        ) {
            throw new Error("Turn detection does not match the selected signal or backend");
        }

        let end = request.pcm.address.fromSample;
        const warnings = (result.overlapWarnings ?? []).map((span) => {
            if (!containsSamples(request.pcm.address, span) || span.fromSample < end) {
                throw new Error("Unordered or out-of-route overlap warning");
            }

            end = span.toSample;
            return Object.freeze({ fromSample: span.fromSample, toSample: span.toSample });
        });
        const sealed = capturedTurns({ pcm: request.pcm, lines: result.turns });
        if (sealed.kind !== "ok") {
            throw new Error("Missing or out-of-route turns");
        }
        const groups = new Set(sealed.turns.map((turn) => turn.group));
        return new DetectedRoute(
            diarizer.id,
            request.pcm,
            Object.freeze(sealed),
            Object.freeze(warnings),
            result.runtime?.embeddingDigest,
            Object.freeze((result.voices ?? []).filter((voice) => groups.has(voice.group)))
        );
    }

    /** Cropping a display range never reruns clustering or invents new speaker IDs. */
    view(pcm: VerifiedPcm): DetectedRoute {
        if (pcm === this.pcm) {
            return this;
        }
        const { fromSample, toSample } = pcm.address;
        const expected = {
            ...this.pcm.address,
            fromSample,
            toSample,
            pcmDigest: pcmDigest(this.pcm.copySamples(pcm.address)),
        };
        if (!Bun.deepEquals(expected, pcm.address)) {
            throw new Error("The requested view is outside the verified recording or its samples changed");
        }
        function clip<T extends PhysicalSpan>(row: T) {
            const start = Math.max(row.fromSample, fromSample);
            const end = Math.min(row.toSample, toSample);
            return start < end ? [Object.freeze({ ...row, fromSample: start, toSample: end })] : [];
        }
        const result = capturedTurns({ pcm, lines: this.result.turns.flatMap(clip) });
        if (result.kind !== "ok") {
            throw new Error("No observed speech in the view");
        }
        return new DetectedRoute(
            this.backend,
            pcm,
            Object.freeze(result),
            Object.freeze(this.overlapWarnings.flatMap(clip)),
            this.embeddingDigest,
            this.voices
        );
    }

    /** The same sound with its turns sorted into other voices (`sortVoices`). */
    withVoices(sorted: { turns: readonly AnonymousTurn[]; voices: readonly TurnVoice[] }): DetectedRoute {
        const result = capturedTurns({ pcm: this.pcm, lines: sorted.turns });
        if (result.kind !== "ok" || result.turns.length !== this.result.turns.length) {
            throw new Error("Sorted voices must keep every turn of the detection");
        }

        return new DetectedRoute(
            this.backend,
            this.pcm,
            Object.freeze(result),
            this.overlapWarnings,
            this.embeddingDigest,
            Object.freeze([...sorted.voices])
        );
    }

    bind(input: VoiceSamplingInput): VoiceSamplingInput {
        if (!Bun.deepEquals(this.pcm.address, input.pcm.address)) {
            throw new Error("Voice sampling and detection require the same physical route");
        }
        if (input.targetGroup !== undefined) {
            throw new Error("Cannot transfer a target group between independent detections");
        }

        const extra = this.overlapWarnings.map((span) => ({ ...span, kind: "overlap" as const }));
        const masks = extra.length
            ? acousticDigest(["overlap-warnings/1", this.digest, input.upstream.masks, extra])
            : input.upstream.masks;
        // Anonymous activity has no independently verified overlap mask or mapping to a person.
        return {
            ...input,
            anonymousOnly: true,
            turns: this.result.turns,
            masks: extra.length ? [...input.masks, ...extra] : input.masks,
            upstream: { ...input.upstream, turns: this.digest, masks },
        };
    }
}
