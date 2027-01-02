import { z } from "zod";
import { changeJsonFile, readJsonFile } from "../json-file";
import { clipsDir } from "../paths";
import type { Stage } from "./store";

const speedSchema = z.object({
    /** Seconds of work, without the rests that --max-load asks for, for one hour of the recording. */
    workPerHour: z.number(),
    /** Megabytes that come over the network for one hour of the recording. */
    megabytesPerHour: z.number(),
    /** Seconds of loading for one hour of the recording. */
    loadPerHour: z.number(),
    /** How many hours of recordings it was measured on; 0 is a first guess. */
    hours: z.number(),
});
export type Speed = z.infer<typeof speedSchema>;

const fileSchema = z.object({ version: z.literal(1), stages: z.record(z.string(), speedSchema) });

/** Newer runs count more: the Mac, its load and the network change. */
const MEMORY_HOURS = 6;

const speedsPath = () => clipsDir("measure-speeds.json");

/** What the stages took on this Mac so far, else what they took where they were built (M4 Max, 2026-12-28). */
export function readSpeeds(guess: Record<Stage, Speed>): Record<Stage, Speed> {
    const saved = readJsonFile(speedsPath(), fileSchema)?.stages ?? {};
    return { ...guess, ...saved };
}

export interface Measured {
    /** Seconds of the recording that were read. */
    readSec: number;
    workSec: number;
    loadSec: number;
    bytes: number;
}

/** Remembers how long a piece took. */
export function learnSpeed(stage: Stage, { readSec, workSec, loadSec, bytes }: Measured): void {
    const hours = readSec / 3600;

    if (hours <= 0) {
        return;
    }

    changeJsonFile(speedsPath(), fileSchema, (saved) => {
        const old = saved?.stages[stage];
        const known = Math.min(old?.hours ?? 0, MEMORY_HOURS);
        const mix = (before: number | undefined, now: number) => ((before ?? 0) * known + now) / (known + hours);
        const learned = {
            workPerHour: mix(old?.workPerHour, workSec),
            megabytesPerHour: mix(old?.megabytesPerHour, bytes / 1e6),
            loadPerHour: mix(old?.loadPerHour, loadSec),
            hours: known + hours,
        };
        return { version: 1 as const, stages: { ...saved?.stages, [stage]: learned } };
    });
}
