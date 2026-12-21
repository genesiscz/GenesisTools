import { createRequire } from "node:module";
import { parentPort, Worker, workerData } from "node:worker_threads";
import { sha256File } from "@genesiscz/utils/fs/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { pcmDigest } from "../signal/VerifiedPcm";
import { boundNativeTail, segments as segmentSchema, settings } from "./native-protocol";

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
    const [parent, remainingMs, segmentation, embedding] = process.argv.slice(2);
    const parentPid = Number(parent);
    if (
        process.ppid !== parentPid ||
        parentPid <= 1 ||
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
    // A segment past the last sample would make the parent refuse every turn of the clip.
    const segments = boundNativeTail(
        segmentSchema.parse(diarizer.process(samples)),
        samples.length,
        segmentationDigest
    );

    // Private parent/worker protocol. Never forward diagnostics, paths or PCM.
    const wire = SafeJSON.stringify({ segments, version, segmentationDigest, embeddingDigest, pcmDigest: digest });
    if (wire.length > 1024 * 1024) {
        throw new Error("Oversized diarizer result");
    }

    await Bun.write(Bun.stdout, wire);
}
