import type { Detection, Diarizer, TurnRequest } from "../engine/diarization/Diarizer";
import type { VerifiedPcm } from "../engine/signal/VerifiedPcm";
import { audioJob, type Compute, decodedOutput, type Profile, type Submission, validateResult } from "./contract";

/** Only verified window samples can cross the boundary. The clock stays on the device. */
export class BoundDiarizer implements Diarizer {
    readonly id = "portable";
    readonly needsProjection = true;
    private readonly submission;
    constructor(
        private binding: { pcm: VerifiedPcm; profile: Profile; compute: Compute },
        child?: Pick<Submission, "intent" | "createdMs">
    ) {
        const job = audioJob(binding.pcm, binding.profile.id);
        this.submission = { ...job.submission, ...child };
        job.body.fill(0);
    }
    async detect({ pcm, timeoutMs, signal }: TurnRequest): Promise<Detection> {
        if (!Bun.deepEquals(pcm.address, this.binding.pcm.address)) {
            return { kind: "unavailable", reason: "changed source" };
        }
        if (signal?.aborted) {
            return { kind: "cancelled", reason: "cancelled" };
        }
        const { compute, profile } = this.binding;
        const body = new Uint8Array(pcm.copySamples().buffer);
        try {
            const result = await compute.run(
                { submission: this.submission, body },
                {
                    signal: signal ?? new AbortController().signal,
                    deadlineMs: Date.now() + timeoutMs,
                    onProgress: () => {},
                }
            );
            if ("fault" in result) {
                return { kind: result.fault === "cancelled" ? "cancelled" : "unavailable", reason: result.fault };
            }
            const valid = validateResult({ raw: result, submission: this.submission, profile });
            return valid ? decodedOutput(pcm, valid) : { kind: "unavailable", reason: "mismatched result" };
        } finally {
            body.fill(0);
        }
    }
}
