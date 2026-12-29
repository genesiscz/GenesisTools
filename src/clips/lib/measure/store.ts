import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { boxSchema } from "../facts";
import { clipsDir } from "../paths";
import type { FrameNumbers } from "../signals/picture-track";
import type { Track, TrackPiece } from "../signals/tracks";
import { frameSchema, trackSchema } from "./schemas";

/**
 * What a pass over a recording reads. "listen" and "glance" cover all of it, "look" is one key frame every ten seconds,
 * "read" is what a game writes for a moment, and "close" is the picture around the moments that the others found.
 */
export const STAGES = ["listen", "glance", "look", "read", "close"] as const;
export type Stage = (typeof STAGES)[number];

/** A higher number reads that stage again, because its numbers mean something else now. */
const STAGE_VERSION: Record<Stage, number> = { listen: 1, glance: 1, look: 1, read: 1, close: 1 };

/** Read first: a piece of another version can lack a field that one of today needs. */
const versionSchema = z.object({ version: z.number() });

const pieceSchema = z.object({
    version: z.number(),
    fromSec: z.number(),
    toSec: z.number(),
    tracks: z.array(trackSchema).default([]),
    frames: z.array(frameSchema.extend({ faces: frameSchema.shape.faces.unwrap() })).default([]),
    /** Measures that gave up here; the next run reads this piece again for them. */
    failed: z.array(z.string()).default([]),
    /** What was read of the recording. A close piece holds stretches, and between them nobody looked. */
    covers: z.array(z.object({ fromSec: z.number(), toSec: z.number() })),
    /** What was asked for beside the usual: the words on the screen, the zones of a game. */
    asked: z.array(z.string()).default([]),
});
export type Piece = z.infer<typeof pieceSchema>;

export function measureDir(vodId: string): string {
    return clipsDir("vods", vodId, "measures");
}

/** Compact: a recording has a million of these numbers, and indented each would take a line. */
export function writeCompact(path: string, value: unknown): void {
    mkdirSync(dirname(path), { recursive: true });
    const part = `${path}.${process.pid}.part`;
    writeFileSync(part, SafeJSON.stringify(value, { strict: true }));
    renameSync(part, path);
}

export type NewPiece = Omit<z.input<typeof pieceSchema>, "version" | "tracks"> & { tracks?: readonly Track[] };

/** Two pieces of stretches can span the same time and hold other parts of it, so those get a number behind their name. */
function pathOf(dir: string, stage: Stage, { fromSec, toSec }: NewPiece): string {
    const name = `${stage}-${Math.round(fromSec)}-${Math.round(toSec)}`;
    let path = join(dir, `${name}.json`);

    for (let i = 2; (stage === "close" || stage === "read") && existsSync(path); i++) {
        path = join(dir, `${name}-${i}.json`);
    }

    return path;
}

export function savePiece(dir: string, stage: Stage, piece: NewPiece): void {
    writeCompact(pathOf(dir, stage, piece), { version: STAGE_VERSION[stage], ...piece });
}

/** The saved pieces of a stage in the order of time; one of an older version counts as not read. */
export function readPieces(dir: string, stage: Stage): Piece[] {
    const names = existsSync(dir)
        ? readdirSync(dir).filter((name) => new RegExp(`^${stage}-\\d+-\\d+(-\\d+)?\\.json$`).test(name))
        : [];
    return names
        .flatMap((name) => {
            const raw: unknown = SafeJSON.parse(readFileSync(join(dir, name), "utf8"), { strict: true });
            const { version } = versionSchema.parse(raw);

            if (version !== STAGE_VERSION[stage]) {
                logger.debug({ dir, name, version }, "[clips] a saved piece of another version counts as not read");
                return [];
            }

            return [pieceSchema.parse(raw)];
        })
        .sort((a, b) => a.fromSec - b.fromSec);
}

/** The pieces of the sound and of the smallest picture, as the signals read them. */
export const trackPieces = (dir: string): TrackPiece[] => [...readPieces(dir, "listen"), ...readPieces(dir, "glance")];

/** Every frame of a stage, with its time in the recording. */
export function framesOf(dir: string, stage: "look" | "read" | "close"): FrameNumbers[] {
    return readPieces(dir, stage)
        .flatMap(({ fromSec, frames }) => frames.map((frame) => ({ ...frame, atSec: frame.atSec + fromSec })))
        .sort((a, b) => a.atSec - b.atSec);
}

const placesSchema = z.object({
    version: z.literal(1),
    /** The rendition whose picture is read, and how high his face is in it. */
    quality: z.string(),
    facePoints: z.number().nullable(),
    homes: z.array(z.object({ face: boxSchema, window: boxSchema, count: z.number() })),
});
export type Places = z.infer<typeof placesSchema>;

const placesPath = (dir: string) => join(dir, "places.json");

export function readPlaces(dir: string): Places | null {
    const path = placesPath(dir);
    return existsSync(path) ? placesSchema.parse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true })) : null;
}

export function savePlaces(dir: string, places: Omit<Places, "version">): Places {
    const saved: Places = { version: 1, ...places };
    writeCompact(placesPath(dir), saved);
    return saved;
}
