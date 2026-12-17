import { createRequire } from "node:module";
import { parentPort, Worker, workerData } from "node:worker_threads";
import { sha256File } from "@genesiscz/utils/fs/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { pcmDigest } from "../signal/VerifiedPcm";

export const clustering = Object.freeze({ numClusters: -1, threshold: 0.5 });
export const settings = Object.freeze({ clustering, minDurationOn: 0.3, minDurationOff: 0.5 });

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
    const check = () => {
        if (process.ppid !== workerData.parentPid || Date.now() >= workerData.deadline) {
            // pid-verified: process.pid identifies this running worker process, independent of the supplied parent pid.
            process.kill(process.pid, "SIGKILL");
        }
    };
    check();
    setInterval(check, 250);
    parentPort.postMessage("ready");
} else if (import.meta.main) {
    const [parent, deadline, segmentation, embedding] = process.argv.slice(2);
    const parentPid = Number(parent);
    if (
        process.ppid !== parentPid ||
        parentPid <= 1 ||
        !segmentation ||
        !embedding ||
        !Number.isSafeInteger(Number(deadline))
    ) {
        throw new Error("Missing inference scope");
    }

    const guard = new Worker(import.meta.path, {
        workerData: { guard: "meeting-turns", parentPid, deadline: Number(deadline) },
    });
    guard.on("error", () => process.exit(1));
    guard.on("exit", () => process.exit(1));
    await new Promise<void>((resolve) => guard.once("message", () => resolve()));
    guard.unref();
    const samples = new Float32Array(await Bun.stdin.arrayBuffer());
    if (!samples.length || samples.length > 300 * 16000 || !samples.every((value) => Math.abs(value) <= 1)) {
        throw new Error("Invalid PCM");
    }

    const segmentationDigest = sha256File(segmentation);
    const embeddingDigest = sha256File(embedding);
    const local = createRequire(import.meta.url);
    const native: NativeModule = local("sherpa-onnx-node");
    const { version } = local("sherpa-onnx-node/package.json");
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

    const digest = pcmDigest(samples);
    const segments = diarizer.process(samples);
    if (!Array.isArray(segments) || segments.length > 10000) {
        throw new Error("Invalid diarizer result");
    }

    // Private parent/worker protocol. Never forward diagnostics, paths or PCM.
    const wire = SafeJSON.stringify({ segments, version, segmentationDigest, embeddingDigest, pcmDigest: digest });
    if (wire.length > 1024 * 1024) {
        throw new Error("Oversized diarizer result");
    }

    await Bun.write(Bun.stdout, wire);
}
