import { createRequire } from "node:module";
import { parentPort, Worker, workerData } from "node:worker_threads";
import { createSpeakerEmbedder } from "@genesiscz/utils/ai/local/runtimes/sherpa/speaker-embedding";
import { sha256File } from "@genesiscz/utils/fs/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { acousticDigest, pcmDigest } from "../signal/VerifiedPcm";
import { ConstrainedGrouping } from "./ConstrainedGrouping";
import {
    boundNativeTail,
    frameModelDigest,
    groupingMethod,
    localTurns,
    sampleLimit,
    segments as segmentSchema,
    settings,
} from "./native-protocol";
import { WindowedTurns } from "./WindowedTurns";

interface NativeModule {
    OfflineSpeakerDiarization: new (
        config: typeof settings & {
            segmentation: { pyannote: { model: string }; numThreads: number };
            embedding: { model: string; numThreads: number };
        }
    ) => { sampleRate: number; process(input: Float32Array): unknown };
}

// A timer on the inference thread cannot run while the native add-on blocks. The guard signals only its own process.
if (parentPort && workerData?.guard === "meeting-turns") {
    // Elapsed time only: a wall clock change must not end or extend the run. Each thread has its own origin.
    const deadline = performance.now() + workerData.remainingMs;
    const check = () => {
        if (process.ppid !== workerData.parentPid || performance.now() >= deadline) {
            // pid-verified: process.pid identifies this running worker process, independent of the supplied parent pid.
            process.kill(process.pid, "SIGKILL");
        }
    };
    check();
    setInterval(check, 250);
    parentPort.postMessage("ready");
} else if (import.meta.main) {
    const [parent, remainingMs, segmentation, embedding, method, from] = process.argv.slice(2);
    const origin = Number(from);
    const grouping = groupingMethod.parse(method);
    const parentPid = Number(parent);
    if (
        process.ppid !== parentPid ||
        parentPid <= 1 ||
        !Number.isSafeInteger(origin) ||
        origin < 0 ||
        !segmentation ||
        !embedding ||
        !Number.isSafeInteger(Number(remainingMs))
    ) {
        throw new Error("Missing inference scope");
    }

    const guard = new Worker(import.meta.path, {
        workerData: { guard: "meeting-turns", parentPid, remainingMs: Number(remainingMs) },
    });
    guard.on("error", () => process.exit(1));
    guard.on("exit", () => process.exit(1));
    await new Promise<void>((resolve) => guard.once("message", () => resolve()));
    guard.unref();
    const samples = new Float32Array(await Bun.stdin.arrayBuffer());
    if (!samples.length || samples.length > sampleLimit(grouping) || !samples.every((value) => Math.abs(value) <= 1)) {
        throw new Error("Invalid PCM");
    }

    const segmentationDigest = sha256File(segmentation);
    const embeddingDigest = sha256File(embedding);
    const local = createRequire(import.meta.url);
    const native: NativeModule = local("sherpa-onnx-node");
    const { version } = local("sherpa-onnx-node/package.json");
    const digest = pcmDigest(samples);
    const { segments, frames, clipped, nativeDigest } =
        grouping === "recording" ? await recording() : await nativeTurns();

    async function recording() {
        if (segmentationDigest !== frameModelDigest) {
            throw new Error("Unsupported recording model");
        }
        const { withFrameModel } = await import("./run-frame-model");
        const { RecordingTurns } = await import("./RecordingTurns");
        const encoder = createSpeakerEmbedder({ modelFile: embedding, threads: 1 });
        const measured = await withFrameModel(segmentation, async (infer, runtime) => {
            const detector = new RecordingTurns(infer, (audio) => {
                const result = encoder.embed(audio);
                return "embedding" in result ? result.embedding : undefined;
            });
            return { ...(await detector.detect(samples, origin)), runtime };
        });
        if (
            sha256File(segmentation) !== segmentationDigest ||
            sha256File(embedding) !== embeddingDigest ||
            pcmDigest(samples) !== digest
        ) {
            throw new Error("Recording inputs changed");
        }
        const { turns, ...frames } = measured;
        return {
            segments: turns.map((turn) => ({
                start: turn.fromSample / 16000,
                end: turn.toSample / 16000,
                speaker: Number(turn.group),
            })),
            frames,
            clipped: 0,
            nativeDigest: acousticDigest(turns),
        };
    }

    async function nativeTurns() {
        const diarizer = new native.OfflineSpeakerDiarization({
            ...settings,
            segmentation: { pyannote: { model: segmentation }, numThreads: 1 },
            embedding: { model: embedding, numThreads: 1 },
        });
        if (
            diarizer.sampleRate !== 16000 ||
            sha256File(segmentation) !== segmentationDigest ||
            sha256File(embedding) !== embeddingDigest
        ) {
            throw new Error("Incompatible or changing runtime assets");
        }

        let clipped = 0;
        // A segment past the last sample would make the parent refuse every turn of the clip.
        const detect = (audio: Float32Array) => {
            const raw = segmentSchema.parse(diarizer.process(audio));
            clipped += raw.filter((segment) => Math.round(segment.end * 16000) > audio.length).length;
            return boundNativeTail(raw, audio.length);
        };
        const segments =
            grouping === "windowed"
                ? new WindowedTurns()
                      .detect({ samples, origin, infer: (block) => localTurns(detect(block)) })
                      .map((turn) => ({
                          start: turn.fromSample / 16000,
                          end: turn.toSample / 16000,
                          speaker: Number(turn.group),
                      }))
                : detect(samples);
        const turns = localTurns(segments);
        const nativeDigest = acousticDigest(turns);
        if (grouping === "constrained" && turns.length) {
            const encoder = createSpeakerEmbedder({ modelFile: embedding, threads: 1 });
            const grouped = new ConstrainedGrouping().regroup({
                samples,
                turns,
                embed(audio) {
                    const result = encoder.embed(audio);
                    return "embedding" in result ? result.embedding : undefined;
                },
            });
            if (grouped.length !== segments.length || sha256File(embedding) !== embeddingDigest) {
                throw new Error("Invalid grouping input or output");
            }
            // The grouping implementation has no authority over timing or coverage.
            for (const [i, segment] of segments.entries()) {
                segment.speaker = Number(grouped[i]!.group);
            }
        }

        const frames = grouping === "frame-aware" ? await readOverlapFrames() : undefined;
        return { segments, frames, clipped, nativeDigest };
        async function readOverlapFrames() {
            if (segmentationDigest !== frameModelDigest) {
                throw new Error("Unsupported segmentation model");
            }
            const { runFrameModel } = await import("./run-frame-model");
            const observation = await runFrameModel(segmentation, samples);
            if (sha256File(segmentation) !== segmentationDigest || pcmDigest(samples) !== digest) {
                throw new Error("Frame inputs changed");
            }
            return observation;
        }
    }

    // Private parent/worker protocol. Never forward diagnostics, paths or PCM.
    const wire = SafeJSON.stringify({
        segments,
        grouping,
        origin,
        nativeDigest,
        frames,
        clipped,
        version,
        segmentationDigest,
        embeddingDigest,
        pcmDigest: digest,
    });
    if (wire.length > 1024 * 1024) {
        throw new Error("Oversized diarizer result");
    }

    await Bun.write(Bun.stdout, wire);
}
