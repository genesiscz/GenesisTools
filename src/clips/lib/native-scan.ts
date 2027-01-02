import { existsSync } from "node:fs";
import { faceReadiness } from "@app/macos/lib/permissions/part-readiness";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { genesisAppLauncherPath } from "@genesiscz/utils/macos/genesis-app";
import { heavyTurn } from "@genesiscz/utils/process/heavy-turn";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import {
    type CutoutFaceLine,
    type CutoutMaskLine,
    type CutoutReadingLine,
    cutoutFaceShape,
    cutoutMaskShape,
    readingSchema,
} from "./cutout-lines";
import { type Box, type Fact, factSchema } from "./facts";
import { lineReader } from "./json-lines";

const { log } = logger.scoped("clips-scan");

const FACE = "--clips-scan";

/** The sensors of the app's face `--clips-scan` (the library GenesisKitVideo), by the name its `--sensors` takes. */
export const NATIVE_SENSORS = [
    "webcam",
    "head",
    "text",
    "motion",
    "sound",
    "beat",
    "matte",
    "voice",
    "track",
    "cutout",
] as const;
export type NativeSensor = (typeof NATIVE_SENSORS)[number];
export type CutoutLines = {
    readings: CutoutReadingLine[];
    masks: CutoutMaskLine[];
    face: CutoutFaceLine | null;
};

const lineSchema = z.discriminatedUnion("type", [
    z.object({ type: z.literal("movie"), durationSec: z.number(), width: z.number(), height: z.number() }),
    z.object({ type: z.literal("fact"), fact: factSchema }),
    z.object({ type: z.literal("progress"), percent: z.number() }),
    z.object({
        type: z.literal("done"),
        seconds: z.number(),
        frames: z.number().optional(),
        framesWithHead: z.number().optional(),
        framesTracked: z.number().optional(),
        /** `flicker`: mean change of the soft edge between two masks where the picture stands still, in 255 grey levels. */
        matte: z
            .object({
                frames: z.number(),
                masked: z.number(),
                flicker: z.object({ model: z.number(), held: z.number() }),
            })
            .optional(),
        /** Seconds of work per stage, without the rests. */
        work: z.record(z.string(), z.number()).optional(),
    }),
    /** The sensor "cutout": one face of a sampled frame, then the masks of the chosen frame. */
    z.object({ type: z.literal("reading"), reading: readingSchema }),
    z.object({ type: z.literal("cutout"), ...cutoutMaskShape }),
    z.object({ type: z.literal("cutout-face"), ...cutoutFaceShape }),
    /** One sensor gave up; the facts of the others are good. */
    z.object({ type: z.literal("failed"), sensor: z.string(), error: z.string() }),
    z.object({ type: z.literal("error"), error: z.string() }),
]);
type ScanLine = z.infer<typeof lineSchema>;

export interface NativeScan {
    facts: Fact[];
    movie: { durationSec: number; width: number; height: number };
    stats: Omit<Extract<ScanLine, { type: "done" }>, "type">;
    /** Sensors that gave up. They count as not run, so the next scan tries them again. */
    failed: Array<{ sensor: string; error: string }>;
    /** What the sensor "cutout" printed; empty without it. */
    cutout: CutoutLines;
}

export interface NativeScanInput {
    movie: string;
    sensors: readonly NativeSensor[];
    /** The streamer's webcam box from an earlier clip. */
    webcamBox: Box | null;
    /** For the sensor "matte": the file it writes, and where the person is looked for. */
    matte?: { path: string; spans: ReadonlyArray<{ fromSec: number; toSec: number; box: Box }> };
    /** For the sensor "voice": the sound file it writes. */
    voice?: string;
    /** For the sensor "cutout": where the PNGs go, and the chosen frame; without a time it only reads the faces. */
    cutout?: { dir: string; atSec?: number };
    /** For the sensor "track": the click. `size` is the height of the thing, a share of the picture's height. */
    track?: { x: number; y: number; atSec: number; size?: number; forSec?: number };
    maxLoad: number;
    onProgress?: (percent: number) => void;
    signal?: AbortSignal;
}

/** Collects the face's JSON lines; a line cut in two by the pipe waits for its other half. */
export function scanReader(onProgress?: (percent: number) => void) {
    const facts: Fact[] = [];
    let movie: NativeScan["movie"] | undefined;
    let stats: NativeScan["stats"] | undefined;
    const failed: NativeScan["failed"] = [];
    const cutout: CutoutLines = { readings: [], masks: [], face: null };

    const take = (text: string) => {
        const line = lineSchema.parse(SafeJSON.parse(text, { strict: true }));

        switch (line.type) {
            case "fact":
                facts.push(line.fact);
                break;
            case "progress":
                onProgress?.(line.percent);
                break;
            case "movie":
                movie = { durationSec: line.durationSec, width: line.width, height: line.height };
                break;
            case "done": {
                const { type: _type, ...rest } = line;
                stats = rest;
                break;
            }
            case "reading":
                cutout.readings.push(line.reading);
                break;
            case "cutout": {
                const { type: _type, ...mask } = line;
                cutout.masks.push(mask);
                break;
            }
            case "cutout-face": {
                const { type: _type, ...face } = line;
                cutout.face = face;
                break;
            }
            case "failed":
                failed.push({ sensor: line.sensor, error: line.error });
                break;
            case "error":
                throw new Error(line.error);
        }
    };

    return {
        push: lineReader(take),
        result(): NativeScan {
            if (!movie || !stats) {
                throw new Error("the scan ended before it was done");
            }

            return { facts, movie, stats, failed, cutout };
        },
    };
}

/** Answers the app that can scan, or throws with the command that builds one. The app is never built from here. */
export function requireScanner(): string {
    const readiness = faceReadiness(FACE, { build: "refuse", stale: "accept" });
    const launcher = genesisAppLauncherPath();

    if (!readiness.ready) {
        throw new Error(`The scan needs GenesisTools.app with the sensors part: ${readiness.sentence}`);
    }

    if (!existsSync(launcher)) {
        throw new Error(`GenesisTools.app is missing at ${launcher}`);
    }

    return launcher;
}

/**
 * Throws when a sensor gave up, for a caller that asked for it alone: what it keeps then counts as done and is never made
 * again, so a pass that failed must not be kept.
 */
export function assertRan({ failed }: Pick<NativeScan, "failed">, sensor: NativeSensor, what: string): void {
    const gaveUp = failed.find((one) => one.sensor === sensor);

    if (gaveUp) {
        throw new Error(`${what} could not be made: ${gaveUp.error}`);
    }
}

/** Runs the on-device sensors of GenesisTools.app over one movie. */
export function runNativeScan(input: NativeScanInput): Promise<NativeScan> {
    return heavyTurn("Clips looks at a movie", () => scanNow(input), { signal: input.signal });
}

async function scanNow(input: NativeScanInput): Promise<NativeScan> {
    const launcher = requireScanner();
    const { webcamBox: box, matte, voice, track, cutout } = input;
    const sides = ({ x, y, width, height }: Box) => [x, y, width, height].join(",");
    const command = [
        launcher,
        FACE,
        "--movie",
        input.movie,
        "--sensors",
        input.sensors.join(","),
        "--max-load",
        String(input.maxLoad),
        ...(box ? ["--webcam-box", sides(box)] : []),
        ...(voice ? ["--voice", voice] : []),
        ...(cutout
            ? ["--cutout", cutout.dir, ...(cutout.atSec === undefined ? [] : ["--cutout-at", String(cutout.atSec)])]
            : []),
        ...(matte
            ? [
                  "--matte",
                  matte.path,
                  "--matte-spans",
                  matte.spans.map((span) => `${span.fromSec},${span.toSec},${sides(span.box)}`).join(";"),
              ]
            : []),
        ...(track
            ? [
                  "--track-at",
                  [track.x, track.y, track.atSec].join(","),
                  ...(track.size === undefined ? [] : ["--track-size", String(track.size)]),
                  ...(track.forSec === undefined ? [] : ["--track-for", String(track.forSec)]),
              ]
            : []),
    ];
    return readScan({ command, onProgress: input.onProgress, signal: input.signal });
}

/** Runs one scan command and reads what it prints. A line that makes the result unusable also ends the command. */
export async function readScan({
    command,
    onProgress,
    signal,
}: {
    command: string[];
    onProgress?: (percent: number) => void;
    signal?: AbortSignal;
}): Promise<NativeScan> {
    const reader = scanReader(onProgress);
    const doomed = new AbortController();
    let refusal: unknown;

    try {
        await runVideoCommand({
            command,
            signal: signal ? AbortSignal.any([signal, doomed.signal]) : doomed.signal,
            timeoutMs: 60 * 60_000,
            onStdout: (chunk) => {
                if (doomed.signal.aborted) {
                    return;
                }

                try {
                    reader.push(chunk);
                } catch (error) {
                    refusal = error;
                    doomed.abort();
                }
            },
        });
    } catch (error) {
        // The face names its reason in an error line; the exit code alone says nothing.
        log.debug({ error, command }, "the scan face failed");
        throw refusal ?? error;
    }

    if (refusal) {
        throw refusal;
    }

    return reader.result();
}
