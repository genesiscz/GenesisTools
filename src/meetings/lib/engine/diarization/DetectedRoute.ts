import type { VoiceSamplingInput } from "../sampling/VoiceSampler";
import { acousticDigest, type VerifiedPcm } from "../signal/VerifiedPcm";
import type { Diarizer, TurnRequest } from "./Diarizer";
import type { TurnResult } from "./turns";

/** Projection and sampling consume one successful detection on exactly one physical route. */
export class DetectedRoute {
    private readonly digest: string;

    private constructor(
        readonly backend: string,
        private readonly pcm: VerifiedPcm,
        readonly result: Extract<TurnResult, { kind: "ok" }>
    ) {
        this.digest = acousticDigest(["detected-route/1", backend, pcm.address, result.turns]);
    }

    static async detect(diarizer: Diarizer, request: TurnRequest, signal?: AbortSignal) {
        const signals = [signal, request.signal].filter((s): s is AbortSignal => s !== undefined);
        const result = await diarizer.detect({ ...request, signal: AbortSignal.any(signals) });
        if (result.kind !== "ok") {
            throw new Error(`Turn comparison unavailable: ${result.reason}`);
        }
        if (
            result.pcmDigest !== request.pcm.address.pcmDigest ||
            (result.runtime && result.runtime.backend !== diarizer.id)
        ) {
            throw new Error("Turn detection does not match the selected signal or backend");
        }

        return new DetectedRoute(diarizer.id, request.pcm, Object.freeze(result));
    }

    bind(input: VoiceSamplingInput): VoiceSamplingInput {
        if (!Bun.deepEquals(this.pcm.address, input.pcm.address)) {
            throw new Error("Voice sampling and detection require the same physical route");
        }
        if (input.targetGroup !== undefined) {
            throw new Error("Cannot transfer a target group between independent detections");
        }

        // Anonymous activity has no independently verified overlap mask or mapping to a person.
        return {
            ...input,
            anonymousOnly: true,
            turns: this.result.turns,
            upstream: { ...input.upstream, turns: this.digest },
        };
    }
}
