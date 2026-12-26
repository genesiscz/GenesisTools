import { createRequire } from "node:module";
import { parentPort, Worker, workerData } from "node:worker_threads";
import { createSpeakerEmbedder } from "@genesiscz/utils/ai/local/runtimes/sherpa/speaker-embedding";
import { sha256File } from "@genesiscz/utils/fs/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { acousticDigest, pcmDigest } from "../signal/VerifiedPcm";
import {
    answerLimits,
    boundNativeTail,
    frameModelDigest,
    groupingMethod,
    linksWindows,
    localTurns,
    sampleLimit,
    segments as segmentSchema,
    settings,
} from "./native-protocol";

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
    const [parent, remainingMs, segmentation, embedding, method, from, most] = process.argv.slice(2);
    const origin = Number(from);
    const grouping = groupingMethod.parse(method);
    const parentPid = Number(parent);
    const maxVoices = most ? Number(most) : undefined;
    if (
        process.ppid !== parentPid ||
        parentPid <= 1 ||
        !Number.isSafeInteger(origin) ||
        origin < 0 ||
        (maxVoices !== undefined && (!Number.isSafeInteger(maxVoices) || maxVoices < 1)) ||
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
    const { segments, frames, clipped, nativeDigest, voices } = linksWindows(grouping)
        ? await recording()
        : await nativeTurns();

    async function recording() {
        if (segmentationDigest !== frameModelDigest) {
            throw new Error("Unsupported recording model");
        }
        const { withFrameModel } = await import("./run-frame-model");
        const { RecordingTurns } = await import("./RecordingTurns");
        const { GlobalVoices, globalLocalVoices } = await import("./GlobalVoices");
        const encoder = createSpeakerEmbedder({ modelFile: embedding, threads: 1 });
        const embed = (audio: Float32Array) => {
            const result = encoder.embed(audio);
            return "embedding" in result ? result.embedding : undefined;
        };
        const measured = await withFrameModel(segmentation, async (infer, runtime) => {
            const detector = new RecordingTurns(infer, embed, () => new GlobalVoices({ maxVoices }), globalLocalVoices);
            return { ...(await detector.detect(samples, origin)), runtime };
        });
        if (
            sha256File(segmentation) !== segmentationDigest ||
            sha256File(embedding) !== embeddingDigest ||
            pcmDigest(samples) !== digest
        ) {
            throw new Error("Recording inputs changed");
        }
        const { turns, voices, ...frames } = measured;
        return {
            segments: turns.map((turn) => ({
                start: turn.fromSample / 16000,
                end: turn.toSample / 16000,
                speaker: Number(turn.group),
            })),
            frames,
            clipped: 0,
            nativeDigest: acousticDigest(turns),
            voices: voices.map((voice) => ({
                speaker: Number(voice.group),
                vector: voice.vector.map((value) => Math.round(value * 1e6) / 1e6),
                seconds: Math.round(voice.seconds * 1000) / 1000,
            })),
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

        const raw = segmentSchema.parse(diarizer.process(samples));
        // A segment past the last sample would make the parent refuse every turn of the clip.
        const clipped = raw.filter((segment) => Math.round(segment.end * 16000) > samples.length).length;
        const segments = boundNativeTail(raw, samples.length);
        const nativeDigest = acousticDigest(localTurns(segments));
        return { segments, frames: undefined, clipped, nativeDigest, voices: undefined };
    }

    // Private parent/worker protocol. Never forward diagnostics, paths or PCM.
    const wire = SafeJSON.stringify({
        segments,
        grouping,
        origin,
        nativeDigest,
        frames,
        clipped,
        voices,
        version,
        segmentationDigest,
        embeddingDigest,
        pcmDigest: digest,
    });
    if (wire.length > answerLimits.bytes) {
        throw new Error("Oversized diarizer result");
    }

    await Bun.write(Bun.stdout, wire);
}
