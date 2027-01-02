import type { KnownSound, ScreenZone } from "../signals/types";
import { readPieces, type Stage } from "./store";

export interface Range {
    fromSec: number;
    toSec: number;
}

export const LISTEN_SEC = 1200;
const LOOK_SEC = 1800;
/** A stretch shorter than this at the end is left out. */
const LEAST_SEC = 5;

/** The parts of the range, cut at the same places in every run, so that a stopped run finds its own pieces. */
export function chunksOf({ fromSec, toSec }: Range, lengthSec: number): Range[] {
    const chunks: Range[] = [];

    for (let at = Math.floor(fromSec / lengthSec) * lengthSec; at < toSec; at += lengthSec) {
        const chunk = { fromSec: Math.max(at, fromSec), toSec: Math.min(at + lengthSec, toSec) };

        if (chunk.toSec - chunk.fromSec >= LEAST_SEC) {
            chunks.push(chunk);
        }
    }

    return chunks;
}

/** What the signals of today want to have read beside what every pass reads. */
export interface Asked {
    /** The zones of the game that is played. */
    zones: readonly ScreenZone[];
    /** The sounds of the game to listen for. */
    sounds: readonly KnownSound[];
    /** Read the large words on the screen. Only the signals of the game need them, and they take most of a look. */
    readsWords: boolean;
}

/** A text that a game shows only for a moment has a stage of its own; the others are read wherever somebody looks. */
export const isBrief = (zone: ScreenZone) => zone.reads === "text" && zone.everySec !== undefined;
/** That stage reads only a tenth of the recording beside his reactions, so the look every ten seconds takes the rest. */
const isLookedAt = (zone: ScreenZone) => !isBrief(zone) || zone.beside === "reactions";
export const lastingTexts = (zones: readonly ScreenZone[]) =>
    zones.filter((zone) => zone.reads === "text" && isLookedAt(zone));

/** What a stage was asked to read beside what it always reads, so that a later run knows whether it is there. */
export function askedOf({ zones, sounds, readsWords }: Asked, stage: Stage): string[] {
    if (stage === "listen") {
        return sounds.map(({ id, print }) => `${id}:${Bun.hash(print).toString(36)}`);
    }

    const named = (zone: ScreenZone) =>
        `${zone.id}:${[zone.box.x, zone.box.y, zone.box.width, zone.box.height].join(",")}`;

    if (stage === "read") {
        return zones.filter(isBrief).map((zone) => `${named(zone)}/${zone.everySec}`);
    }

    const own = zones.filter((zone) => stage === "glance" || isLookedAt(zone)).map(named);
    return stage === "look" && readsWords ? ["words", ...own] : own;
}

/** The chunks of a stage that no saved piece covers, or that were read without the zones of today or with a failure. */
export function openChunks(context: Asked & Range & { dir: string }, stage: "listen" | "glance" | "look"): Range[] {
    const asked = askedOf(context, stage);
    const saved = readPieces(context.dir, stage).filter(
        (piece) => piece.failed.length === 0 && asked.every((item) => piece.asked.includes(item))
    );
    return chunksOf(context, stage === "look" ? LOOK_SEC : LISTEN_SEC).filter(
        (chunk) =>
            !saved.some(({ covers }) =>
                covers.some((part) => part.fromSec <= chunk.fromSec + 1 && part.toSec >= chunk.toSec - 1)
            )
    );
}

/** What an earlier run read of the texts that a game shows only for a moment, with the zones of today. */
export function briefCovers(context: Asked & { dir: string }): Range[] {
    const asked = askedOf(context, "read");
    return readPieces(context.dir, "read")
        .filter((piece) => piece.failed.length === 0 && asked.every((item) => piece.asked.includes(item)))
        .flatMap((piece) => piece.covers);
}
