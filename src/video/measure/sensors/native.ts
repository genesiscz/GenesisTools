import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { faceReadiness } from "@app/macos/lib/permissions/part-readiness";
import { SafeJSON } from "@genesiscz/utils/json";
import { genesisAppLauncherPath } from "@genesiscz/utils/macos/genesis-app";
import { heavyTurn } from "@genesiscz/utils/process/heavy-turn";
import { JsonLineProcess } from "@genesiscz/utils/process/json-line-process";
import { lineReader } from "@genesiscz/utils/text/line-reader";
import type { Span } from "@genesiscz/utils/video/measure/channel";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import type { Ready, SensorAsk } from "./types";

/** The face of GenesisTools.app that reads a movie into numbers (Sources/Parts/Sensors/SenseFace.swift, over the library GenesisKitVideo). */
const FACE = "--sense";

const real = z.number().finite();
const number = real.nullable();
const voiceLineSchema = z.object({
    type: z.literal("voice"),
    /** The middle of the first window. */
    fromSec: real,
    stepSec: real.positive(),
    windowSec: real.positive(),
    level: z.array(real),
    pitch: z.array(number),
    sure: z.array(real),
});
const soundsLineSchema = z.object({
    type: z.literal("sounds"),
    /** The middle of the first window. */
    fromSec: real,
    stepSec: real.positive(),
    windowSec: real.positive(),
    /** The scores of the classifier, 0 to 1. */
    laugh: z.array(real),
    music: z.array(real),
});
const faceSchema = z.object({
    /** x, y, width and height, shares from the top left. */
    box: z.tuple([real, real, real, real]),
    widthPx: real,
    sure: real,
    yaw: number,
    pitch: number,
    tilt: number,
    mouth: number,
    lidLeft: number,
    lidRight: number,
    /** The middle of the left and of the right eye of the picture: x, y, x, y, shares from the top left. */
    eyes: z.tuple([real, real, real, real]).nullable(),
});
const frameLineSchema = z.object({
    type: z.literal("frame"),
    /** When the movie shows it. */
    atSec: real,
    /** Looks like the one before it. */
    repeat: z.boolean(),
    /** The first one of a new shot. */
    cut: z.boolean(),
    faces: z.array(faceSchema),
});
const followedLineSchema = z.object({
    type: z.literal("followed"),
    /** What was asked for, then still-1, still-2, …: corners of the background, which the pass finds itself. */
    names: z.array(z.string()),
});
const pointsLineSchema = z.object({
    type: z.literal("points"),
    atSec: real,
    repeat: z.boolean(),
    cut: z.boolean(),
    /** x and y in pixels from the top left and the match, for each name; null: not followed there. */
    at: z.array(z.tuple([real, real, real]).nullable()),
});
const lineSchema = z.discriminatedUnion("type", [
    z.object({ type: z.literal("movie"), durationSec: real, width: real, height: real }),
    voiceLineSchema,
    soundsLineSchema,
    frameLineSchema,
    followedLineSchema,
    pointsLineSchema,
    z.object({ type: z.literal("progress"), percent: real }),
    z.object({ type: z.literal("done"), seconds: real }),
    z.object({ type: z.literal("error"), error: z.string() }),
]);

export type VoiceLine = z.infer<typeof voiceLineSchema>;
export type SoundsLine = z.infer<typeof soundsLineSchema>;
export type FrameLine = z.infer<typeof frameLineSchema>;
export type SeenFace = z.infer<typeof faceSchema>;
export type FollowedLine = z.infer<typeof followedLineSchema>;
export type PointsLine = z.infer<typeof pointsLineSchema>;

export interface NativeLines {
    voice: VoiceLine[];
    sounds: SoundsLine | null;
    frames: FrameLine[];
    followed: FollowedLine | null;
    points: PointsLine[];
}

/** Reads the JSON lines of the face. A pass that ends without its last line was cut off and is no pass. */
export function nativeReader() {
    const lines: NativeLines = { voice: [], sounds: null, frames: [], followed: null, points: [] };
    let isDone = false;
    return {
        push: lineReader((text) => {
            const line = lineSchema.parse(SafeJSON.parse(text, { strict: true }));

            switch (line.type) {
                case "voice":
                    lines.voice.push(line);
                    break;
                case "sounds":
                    lines.sounds = line;
                    break;
                case "frame":
                    lines.frames.push(line);
                    break;
                case "followed":
                    lines.followed = line;
                    break;
                case "points":
                    lines.points.push(line);
                    break;
                case "error":
                    throw new Error(line.error);
                case "done":
                    isDone = true;
                    break;
                case "movie":
                case "progress":
                    break;
            }
        }),
        result(): NativeLines {
            if (!isDone) {
                throw new Error("the pass ended before it was done");
            }

            return lines;
        },
    };
}

export function nativeReady(): Ready {
    const readiness = faceReadiness(FACE, { build: "refuse", stale: "accept" });

    if (!readiness.ready) {
        return { ready: false, because: readiness.reason, command: readiness.command };
    }

    const launcher = genesisAppLauncherPath();
    return existsSync(launcher)
        ? { ready: true }
        : {
              ready: false,
              because: `GenesisTools.app is missing at ${launcher}`,
              command: "tools macos permissions install",
          };
}

export interface NativeAsk {
    movie: string;
    pass: "voice" | "sounds" | "face" | "points";
    range: Span;
    /** Only so many pictures, spread over the range. */
    sample?: number;
    follow?: Pick<SensorAsk, "points" | "area">;
    maxLoad: number;
    signal?: AbortSignal;
}

export type Sense = (ask: NativeAsk) => Promise<NativeLines>;

const argsOf = ({ movie, pass, range, sample, follow, maxLoad }: NativeAsk): string[] => [
    movie,
    "--passes",
    pass,
    "--from",
    String(range.fromSec),
    "--to",
    String(range.toSec),
    "--max-load",
    String(maxLoad),
    ...(sample === undefined ? [] : ["--sample", String(sample)]),
    ...(follow
        ? ["--points", follow.points.map(({ name, x, y, atSec }) => `${name}:${x},${y},${atSec}`).join(";")]
        : []),
    ...(follow?.area ? ["--area", follow.area.join(",")] : []),
];

export const senseNative: Sense = (ask) =>
    heavyTurn("measuring a video", () => readNative([genesisAppLauncherPath(), FACE, ...argsOf(ask)], ask.signal), {
        signal: ask.signal,
    });

const servedSchema = z.object({ error: z.string().optional() });
/** The longest time that a line process waits for one answer. */
const SERVE_MS = 120_000;
/** Seconds of work for each second of a movie, on a busy Mac. */
const WORK: Record<NativeAsk["pass"], number> = { voice: 0.1, sounds: 0.06, face: 1.5, points: 1.5 };

/** A pass that may take longer than that gets a process of its own. */
const isShort = ({ pass, range, maxLoad }: NativeAsk): boolean =>
    ((range.toSec - range.fromSec) * WORK[pass] * 100) / maxLoad < SERVE_MS / 1000;

/**
 * One process of the face for many films. Each start of the app registers with the sound services of macOS, and hundreds
 * of starts in a row slow the whole Mac down. It starts with the first film.
 */
export function openSense(folder: string): { sense: Sense; close(): void } {
    let child: JsonLineProcess | null = null;
    const out = join(folder, "sensed.jsonl");
    return {
        sense: (ask) =>
            !isShort(ask)
                ? senseNative(ask)
                : heavyTurn(
                      "measuring a video",
                      async () => {
                          child ??= new JsonLineProcess({ command: [genesisAppLauncherPath(), FACE, "--serve"] });

                          try {
                              const input = { args: argsOf(ask), out };
                              const answer = await child.request({ input, timeoutMs: SERVE_MS, signal: ask.signal });
                              const { error } = servedSchema.parse(answer);

                              if (error !== undefined) {
                                  throw new Error(error);
                              }
                          } catch (error) {
                              // What a process does after a failure is not known, so the next film gets a new one.
                              child.close();
                              child = null;
                              throw error;
                          }

                          const reader = nativeReader();
                          reader.push(readFileSync(out));
                          return reader.result();
                      },
                      { signal: ask.signal }
                  ),
        close: () => child?.close(),
    };
}

/** Runs one command of the face. A line that makes the pass unusable also ends the command. */
export async function readNative(command: string[], signal?: AbortSignal): Promise<NativeLines> {
    const reader = nativeReader();
    const doomed = new AbortController();
    let refusal: unknown;

    try {
        await runVideoCommand({
            command,
            signal: signal ? AbortSignal.any([signal, doomed.signal]) : doomed.signal,
            timeoutMs: 60 * 60_000,
            onStdout(chunk) {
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
        throw refusal ?? error;
    }

    if (refusal) {
        throw refusal;
    }

    return reader.result();
}
