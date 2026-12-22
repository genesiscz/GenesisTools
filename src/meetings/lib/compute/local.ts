import { join } from "node:path";
import { untilAborted } from "@genesiscz/utils/async";
import { sha256File } from "@genesiscz/utils/fs/hash";
import { sha256Json } from "@genesiscz/utils/hash";
import type { Detection, TurnModels } from "../engine/diarization/Diarizer";
import { SherpaDiarizer } from "../engine/diarization/SherpaDiarizer";
import { VerifiedPcm } from "../engine/signal/VerifiedPcm";
import {
    type Compute,
    type Failure,
    fail,
    type Job,
    kindLimits,
    type Profile,
    type Result,
    type Scope,
    submissionSchema,
    validateJob,
    validateResult,
} from "./contract";

export interface WorkerBinding {
    readonly profile: Profile;
    execute(job: Job, scope: Scope): Promise<Result["output"] | Failure>;
}

class LocalCompute implements Compute {
    constructor(
        private readonly worker: WorkerBinding,
        private readonly now: () => number
    ) {}
    async run(input: Job, scope: Scope): Promise<Result | Failure> {
        if (!validateJob(input)) {
            return fail("invalid");
        }
        const { profile } = this.worker;
        const submission = submissionSchema.parse(input.submission);
        if (profile.id !== submission.profile || profile.kind !== submission.spec.kind) {
            return fail("unavailable");
        }
        const start = this.now();
        const deadlineMs = Math.min(scope.deadlineMs, start + kindLimits[submission.spec.kind].lifetime);
        const remaining = deadlineMs - start;
        if (!Number.isFinite(scope.deadlineMs) || !Number.isFinite(remaining) || remaining <= 0) {
            return fail("timeout");
        }
        const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(Math.ceil(remaining))]);
        const body = Uint8Array.from(input.body);
        try {
            signal.throwIfAborted();
            const requestHash = sha256Json(submission);
            const output = await untilAborted(
                this.worker.execute(
                    { submission: structuredClone(submission), body },
                    { ...scope, deadlineMs, signal }
                ),
                signal
            );
            signal.throwIfAborted();

            // A synchronous worker can finish after the deadline before the timer gets a turn.
            if (this.now() >= deadlineMs) {
                return fail("timeout");
            }
            if ("fault" in output) {
                return output;
            }
            return (
                validateResult({
                    raw: {
                        v: 1,
                        intent: submission.intent,
                        requestHash,
                        profile: profile.id,
                        implementationHash: profile.implementationHash,
                        modelHashes: profile.modelHashes,
                        output,
                    },
                    submission,
                    profile,
                }) ?? fail("failed")
            );
        } catch {
            if (scope.signal.aborted) {
                return fail("cancelled");
            }

            // A worker that blocked past the deadline can reject before the timer gets a turn.
            return fail(signal.aborted || this.now() >= deadlineMs ? "timeout" : "failed");
        } finally {
            body.fill(0);
        }
    }
}
export function localCompute({ worker, now = Date.now }: { worker: WorkerBinding; now?: () => number }): Compute {
    return new LocalCompute(worker, now);
}

/** nativeDigest describes the detected turns and varies with every input. */
export function nativeProfile(runtime: NonNullable<Detection["runtime"]>): Profile {
    const code = ["sherpa-worker.ts", "native-protocol.ts", "SherpaDiarizer.ts"].map((file) =>
        sha256File(join(import.meta.dir, "../engine/diarization", file))
    );
    return {
        id: "native-v1",
        kind: "turns",
        implementationHash: sha256Json([runtime.backend, runtime.version, runtime.settings, code]),
        modelHashes: [runtime.segmentationDigest, runtime.embeddingDigest],
    };
}

/** The host supplies pinned paths, never the caller. Worker output is relative to sample zero. */
export function turnsWorker(profile: Profile, models: TurnModels): WorkerBinding {
    const backend = new SherpaDiarizer();
    return {
        profile,
        async execute({ body, submission }, scope) {
            if (submission.spec.kind !== "turns") {
                return fail("invalid");
            }
            const pcm = VerifiedPcm.create(new Float32Array(Uint8Array.from(body).buffer), {
                sourceRevision: submission.sha256,
                pieceId: "job",
                track: "source-mic",
                channel: 0,
                decodeOrigin: "provided",
                sampleRate: 16000,
                fromSample: 0,
                clockMapId: "relative",
            });
            const detection = await backend.detect({
                pcm,
                models,
                timeoutMs: Math.min(30000, Math.floor(scope.deadlineMs - Date.now())),
                signal: scope.signal,
            });
            if (detection.kind === "cancelled") {
                return fail("cancelled");
            }
            const runtime = detection.runtime;
            if (
                !runtime ||
                runtime.backend !== backend.id ||
                nativeProfile(runtime).implementationHash !== profile.implementationHash ||
                !Bun.deepEquals([runtime.segmentationDigest, runtime.embeddingDigest], profile.modelHashes)
            ) {
                return fail("unavailable");
            }
            if (detection.kind === "empty" && detection.reason === "silence") {
                return { kind: "silence" };
            }
            if (detection.kind !== "ok" || detection.pcmDigest !== submission.sha256) {
                return fail("unavailable");
            }
            return {
                kind: "turns",
                overlap: detection.overlap,
                turns: detection.turns.map((t) => ({ first: t.fromSample, end: t.toSample, group: Number(t.group) })),
            };
        },
    };
}
