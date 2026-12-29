import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { readCacheFile, writeJsonFile } from "../json-file";
import type { PartPlan } from "./parts";
import { compilationDir } from "./store";
import type { PlacedPart } from "./top-write";
import { QUALITIES, type Quality } from "./types";

const VERSION = 2;

/** What is known of a part that was rendered. Its length is a whole number of frames, and the places come from it. */
export const partFileSchema = z.object({
    version: z.literal(VERSION),
    frames: z.number().int().positive(),
    seconds: z.number().positive(),
    /** False for a clip without a sound track: it plays silence. */
    hasSound: z.boolean(),
    /** Its loudness before and after it was brought to the one of the compilation. */
    lufs: z.object({ from: z.number().nullable(), to: z.number().nullable() }),
});
export type PartFile = z.infer<typeof partFileSchema>;

const partsDir = (id: string, quality: Quality) => compilationDir(id, "parts", quality);
export const partPath = (id: string, quality: Quality, key: string) => join(partsDir(id, quality), `${key}.mp4`);

export const posterPath = (id: string, quality: Quality, key: string) => `${partPath(id, quality, key)}.jpg`;

/** A small picture of a rendered part, or null. */
export const partPoster = (id: string, key: string): string | null =>
    (key === "" ? [] : QUALITIES.map((quality) => posterPath(id, quality, key))).find((path) => existsSync(path)) ??
    null;

/** The rendered part of this key, or null when it has to be made. */
export function readPart(id: string, quality: Quality, key: string): PartFile | null {
    const path = partPath(id, quality, key);
    return key !== "" && existsSync(path) ? (readCacheFile(`${path}.json`, partFileSchema, VERSION) ?? null) : null;
}

export const savePart = (id: string, quality: Quality, key: string, part: Omit<PartFile, "version">): PartFile =>
    writeJsonFile(`${partPath(id, quality, key)}.json`, partFileSchema, { version: VERSION, ...part });

/** The parts of a quality on the disk, the one that was used last first. */
export function partFiles(id: string, quality: Quality): Array<{ key: string; path: string; usedAt: number }> {
    const dir = partsDir(id, quality);
    return (existsSync(dir) ? readdirSync(dir) : [])
        .filter((name) => name.endsWith(".mp4") && !name.startsWith("."))
        .map((name) => ({
            ...{ key: basename(name, ".mp4"), path: join(dir, name) },
            usedAt: statSync(`${join(dir, name)}.json`, { throwIfNoEntry: false })?.mtimeMs ?? 0,
        }))
        .sort((a, b) => b.usedAt - a.usedAt);
}

/** Where each part will lie, by its rendered length, or by what its edit plays while it is not rendered. */
export function placeParts(id: string, quality: Quality, plans: readonly PartPlan[], fps: number): PlacedPart[] {
    let frames = 0;
    return plans.map(({ entry, key, plays, texts, seconds, title, lines }) => {
        const own = readPart(id, quality, key)?.frames ?? Math.max(1, Math.round(seconds * fps));
        const fromSec = frames / fps;
        frames += own;
        return { entry: entry.id, key, fromSec, toSec: frames / fps, plays, texts, title, lines };
    });
}
