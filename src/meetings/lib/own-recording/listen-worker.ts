import { parseArgs } from "node:util";
import { sha256File } from "@genesiscz/utils/fs/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import type { FrameScores } from "../engine/diarization/FrameOverlap";
import { frameModelDigest } from "../engine/diarization/native-protocol";
import { RecordingTurns } from "../engine/diarization/RecordingTurns";
import { withFrameModel } from "../engine/diarization/run-frame-model";
import type { VoiceLinker } from "../engine/diarization/VoiceLinker";
import { echoShares } from "./echo-path";

/**
 * The heavy part of `listen.ts` in a child process: it takes the thread for a minute, and a crash of the native
 * runtime must not end the caller. Float samples come on stdin, the answer goes to stdout as JSON.
 */

/** Below this peak (-80 dBFS) a window is the encoder's own silence: a call track is that while nobody plays sound. */
const DIGITAL_SILENCE = 1e-4;
const FRAMES = 589;
const CLASSES = 7;

/** What the model answers for silence, in its own shape: state 0 (quiet) is certain in every frame. */
function silentScores(): FrameScores {
    const data = new Float32Array(FRAMES * CLASSES).fill(-100);
    for (let frame = 0; frame < FRAMES; frame++) {
        data[frame * CLASSES] = 0;
    }

    return { dims: [1, FRAMES, CLASSES], data };
}

/** No voice gets a vector here, so nothing is joined. */
const noVoices: VoiceLinker = { add() {}, separate() {}, assign: () => new Map() };

/** Where the engine's frame model hears speech, in samples. Who speaks is not asked. */
async function speech(samples: Float32Array, model: string): Promise<Array<[number, number]>> {
    if (sha256File(model) !== frameModelDigest) {
        throw new Error("Unsupported speech model");
    }

    const silence = silentScores();
    const { turns } = await withFrameModel(model, (infer) =>
        new RecordingTurns(
            async (window) => (window.some((value) => Math.abs(value) >= DIGITAL_SILENCE) ? infer(window) : silence),
            () => undefined,
            () => noVoices,
            { minVoice: Number.POSITIVE_INFINITY }
        ).detect(samples)
    );
    return turns.map((turn) => [turn.fromSample, turn.toSample]);
}

/** Each microphone signal is followed by its call signal of the same length. */
function echo(samples: Float32Array, lengths: readonly number[]): number[][] {
    let at = 0;
    return lengths.map((length) => {
        const mic = samples.subarray(at, at + length);
        const call = samples.subarray(at + length, at + 2 * length);
        at += 2 * length;
        return echoShares(mic, call).map((share) => Math.round(share * 1000) / 1000);
    });
}

if (import.meta.main) {
    const { model, echo: lengths } = parseArgs({
        options: { model: { type: "string" }, echo: { type: "string" } },
    }).values;
    const samples = new Float32Array(await Bun.stdin.arrayBuffer());
    const answer = model
        ? await speech(samples, model)
        : echo(samples, (lengths ?? "").split(",").filter(Boolean).map(Number));
    await Bun.write(Bun.stdout, SafeJSON.stringify(answer));
}
