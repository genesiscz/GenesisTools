import { writeFileSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import type { Box } from "../facts";
import { lineReader } from "../json-lines";
import { requireScanner } from "../native-scan";
import type { FrameNumbers } from "../signals/picture-track";
import type { Track } from "../signals/tracks";
import type { KnownSound, ScreenZone } from "../signals/types";
import { frameSchema, trackSchema } from "./schemas";

const { log } = logger.scoped("clips-measure");

const lineSchema = z.discriminatedUnion("type", [
    trackSchema.extend({ type: z.literal("track") }),
    frameSchema.extend({ type: z.literal("frame") }),
    z.object({ type: z.literal("movie") }),
    z.object({ type: z.literal("done"), seconds: z.number() }),
    /** One measure gave up; the others are good. */
    z.object({ type: z.literal("failed"), sensor: z.string(), error: z.string() }),
    z.object({ type: z.literal("error"), error: z.string() }),
]);

const printLineSchema = z.object({ print: z.string().optional(), error: z.string().optional() });

/** What the app reads of each frame (GenesisKitVideo/Measure/PictureMeasures.swift). */
export type PictureMeasureId = "face" | "hand" | "stir" | "words" | "zones" | "sheet";

export interface NativeMeasureInput {
    movie: string;
    /** The sound: levels, pitch, classes, and how well each of these sounds of a game fits. */
    listen?: { sounds: readonly KnownSound[] };
    /** The picture, frame by frame. */
    watch?: {
        measures: readonly PictureMeasureId[];
        /** Where the streamer is known to sit; none reads every face of the picture. */
        windows: readonly Box[];
        zones: readonly ScreenZone[];
        /** Frames a second for movement, and how many of them are read for faces. */
        fps: number;
        facesPerSec: number;
    };
    maxLoad: number;
    signal?: AbortSignal;
}

export interface NativeMeasured {
    tracks: Track[];
    frames: FrameNumbers[];
    /** How long the app took, with its rests. */
    seconds: number;
    /** Measures that gave up, with the reason. Their numbers are unknown, so the next run tries them again. */
    failed: Array<{ measure: string; error: string }>;
}

/** Reads a part of a recording with the app. A test passes its own. */
export type NativeMeasure = (input: NativeMeasureInput) => Promise<NativeMeasured>;

const sides = ({ x, y, width, height }: Box) => [x, y, width, height].map((side) => side.toFixed(4)).join(",");

function watchArgs(watch: NonNullable<NativeMeasureInput["watch"]>): string[] {
    const { measures, windows, zones, fps, facesPerSec } = watch;
    return [
        "--measures",
        measures.join(","),
        "--fps",
        String(fps),
        "--faces-per-sec",
        String(facesPerSec),
        ...(windows.length > 0 ? ["--windows", windows.map(sides).join(";")] : []),
        ...(zones.length > 0 ? ["--zones", zones.map((zone) => `${zone.id}:${sides(zone.box)}`).join(";")] : []),
    ];
}

/** The prints go through a file beside the movie, because each has some thousand letters. */
function listenArgs(movie: string, sounds: readonly KnownSound[]): string[] {
    if (sounds.length === 0) {
        return [];
    }

    const path = `${movie}.sounds.json`;
    writeFileSync(
        path,
        SafeJSON.stringify(Object.fromEntries(sounds.map(({ id, print }) => [id, print])), { strict: true })
    );
    return ["--sounds", path];
}

/** Makes the print of a sound from a stretch of a movie: what a `KnownSoundSignal` listens for. */
export async function printOfSound({
    movie,
    id,
    fromSec,
    toSec,
    signal,
}: {
    movie: string;
    id: string;
    fromSec: number;
    toSec: number;
    signal?: AbortSignal;
}): Promise<KnownSound> {
    let print: string | null = null;
    let refusal: string | null = null;
    const read = lineReader((text) => {
        const line = printLineSchema.parse(SafeJSON.parse(text, { strict: true }));
        print ??= line.print ?? null;
        refusal ??= line.error ?? null;
    });
    const command = [requireScanner(), "--clips-scan", "--movie", movie, "--sensors", "print"];
    const run = runVideoCommand({
        command: [...command, "--print-of", [id, fromSec, toSec].join(",")],
        signal,
        timeoutMs: 5 * 60_000,
        onStdout: read,
    });

    try {
        await run;
    } catch (error) {
        throw refusal ? new Error(refusal) : error;
    }

    if (!print) {
        throw new Error("the app made no print of that sound; it may be older than this command");
    }

    return { id, print };
}

export const measureWithApp: NativeMeasure = async ({ movie, listen, watch, maxLoad, signal }) => {
    const measured: NativeMeasured = { tracks: [], frames: [], seconds: 0, failed: [] };
    let isDone = false;
    let refusal: Error | undefined;
    const take = (text: string) => {
        const line = lineSchema.parse(SafeJSON.parse(text, { strict: true }));

        switch (line.type) {
            case "track": {
                const { type: _type, ...track } = line;
                measured.tracks.push(track);
                break;
            }
            case "frame": {
                const { type: _type, faces, ...frame } = line;
                measured.frames.push(faces ? { ...frame, faces } : { ...frame, faces: [], movesOnly: true });
                break;
            }
            case "done":
                measured.seconds = line.seconds;
                isDone = true;
                break;
            case "failed":
                measured.failed.push({ measure: line.sensor, error: line.error });
                break;
            case "error":
                throw new Error(line.error);
        }
    };
    const read = lineReader(take);
    const command = [
        requireScanner(),
        "--clips-scan",
        "--movie",
        movie,
        "--sensors",
        [listen ? "listen" : null, watch ? "watch" : null].filter(Boolean).join(","),
        "--max-load",
        String(maxLoad),
        ...(listen ? listenArgs(movie, listen.sounds) : []),
        ...(watch ? watchArgs(watch) : []),
    ];

    try {
        await runVideoCommand({
            command,
            signal,
            timeoutMs: 60 * 60_000,
            onStdout: (chunk) => {
                try {
                    read(chunk);
                } catch (error) {
                    refusal ??= error instanceof Error ? error : new Error(String(error));
                }
            },
        });
    } catch (error) {
        // The face names its reason in an error line; the exit code alone says nothing.
        log.debug({ error, command }, "the measure face failed");
        throw refusal ?? error;
    }

    if (refusal) {
        throw refusal;
    }

    if (!isDone) {
        throw new Error("the app ended before it had read all of it");
    }

    return measured;
};
