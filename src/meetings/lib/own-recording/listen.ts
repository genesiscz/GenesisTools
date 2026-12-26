import { existsSync } from "node:fs";
import { join } from "node:path";
import { ensureDiarizationModels, SEGMENTATION_MODEL } from "@genesiscz/utils/ai/local/runtimes/sherpa/models";
import { env } from "@genesiscz/utils/env";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import { frameModelDigest } from "../engine/diarization/native-protocol";
import { recordingGrid } from "../engine/diarization/RecordingTurns";
import { ECHO_RATE } from "./echo-path";

/** From second, to second. */
export type Stretch = readonly [fromSec: number, toSec: number];

/** The model and the decoder work at this rate. */
export const SPEECH_RATE = 16_000;

/** Two signals of `ECHO_RATE`, of one length and with one second 0. */
export interface EchoPair {
    mic: Float32Array;
    call: Float32Array;
}

/** Hears a sound: where somebody speaks in it, whoever it is, and how much of it is another sound's echo. */
export interface Listener {
    /** Changes when the same sound could give another answer. */
    readonly id: string;
    /** False: a part of it is not installed on this Mac. */
    available(): boolean;
    /** Brings what `available` misses to this Mac. */
    install?(): Promise<unknown>;
    /** The speech of each clip (`SPEECH_RATE`, one channel), in seconds of that clip. Each clip is heard alone. */
    speech(clips: readonly Float32Array[], signal?: AbortSignal): Promise<Stretch[][]>;
    /** `echoShares` of each pair. */
    echo(pairs: readonly EchoPair[], signal?: AbortSignal): Promise<number[][]>;
}

const speechSchema = z.array(z.tuple([z.number().int().nonnegative(), z.number().int().positive()]));
const echoSchema = z.array(z.array(z.number().min(0).max(1)));
/** A minute of sound takes about half a second; on a full Mac ten times that. A stuck child must still end. */
const START_MS = 120_000;
const MS_PER_SOUND_SEC = 100;

async function inChild(options: {
    args: readonly string[];
    samples: Float32Array;
    rate: number;
    signal?: AbortSignal;
}): Promise<unknown> {
    const { args, samples, rate, signal } = options;
    signal?.throwIfAborted();
    const child = Bun.spawn(
        [process.execPath, "--no-install", join(moduleDir(import.meta), "listen-worker.ts"), ...args],
        {
            env: { ...env.getProcessEnv(), OMP_NUM_THREADS: "1" },
            stdin: samples,
            stdout: "pipe",
            stderr: "pipe",
            timeout: START_MS + Math.ceil(samples.length / rate) * MS_PER_SOUND_SEC,
            killSignal: "SIGKILL",
            ...(signal ? { signal } : {}),
        }
    );
    const [wire, problem, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    signal?.throwIfAborted();
    if (code !== 0) {
        throw new Error(`Listening to our own recording failed (exit ${code}): ${problem.slice(-500)}`);
    }

    return SafeJSON.parse(wire, { strict: true });
}

/** The frame model that the engine separates voices with (`GlobalDiarizer`), here without the voices. */
export class FrameModelListener implements Listener {
    readonly id = `pyannote-segmentation-3.0/${frameModelDigest.slice(0, 12)}`;

    available(): boolean {
        return existsSync(SEGMENTATION_MODEL.file);
    }

    install(): Promise<unknown> {
        return ensureDiarizationModels();
    }

    /**
     * One child hears all clips in a row. Each starts on the model's grid, and a grid step of silence follows it, so no
     * window of the model holds two clips.
     */
    async speech(clips: readonly Float32Array[], signal?: AbortSignal): Promise<Stretch[][]> {
        const { step } = recordingGrid;
        let length = 0;
        const starts = clips.map((clip) => {
            const start = length;
            length += (Math.ceil(clip.length / step) + 1) * step;
            return start;
        });
        if (!length) {
            return [];
        }

        const samples = new Float32Array(length);
        for (const [index, clip] of clips.entries()) {
            samples.set(clip, starts[index]!);
        }

        const args = ["--model", SEGMENTATION_MODEL.file];
        const found = speechSchema.parse(await inChild({ args, samples, rate: SPEECH_RATE, signal }));
        return clips.map((clip, index) => {
            const start = starts[index]!;
            return found.flatMap(([from, to]): Stretch[] => {
                const fromSample = Math.max(from - start, 0);
                const toSample = Math.min(to - start, clip.length);
                return fromSample < toSample ? [[fromSample / SPEECH_RATE, toSample / SPEECH_RATE]] : [];
            });
        });
    }

    async echo(pairs: readonly EchoPair[], signal?: AbortSignal): Promise<number[][]> {
        if (!pairs.length) {
            return [];
        }

        const samples = new Float32Array(pairs.reduce((sum, { mic }) => sum + 2 * mic.length, 0));
        let at = 0;
        for (const { mic, call } of pairs) {
            samples.set(mic, at);
            samples.set(call, at + mic.length);
            at += 2 * mic.length;
        }

        const args = ["--echo", pairs.map(({ mic }) => mic.length).join(",")];
        return echoSchema.length(pairs.length).parse(await inChild({ args, samples, rate: ECHO_RATE, signal }));
    }
}
