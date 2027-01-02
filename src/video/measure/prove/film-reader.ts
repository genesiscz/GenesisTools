import { createHash } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { awayFromDesk, type DeskPresence, readDeskPresence } from "@genesiscz/utils/macos/desk-presence";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { openSense } from "../sensors/native";
import type { Sensed, Sensor, SensorAsk } from "../sensors/types";
import { loadPass, passKey, savePass } from "../store";

/** Two films with the same key are the same film, so its pass is read once and kept for the next run. */
export interface ProofFilm {
    key: string;
    /** Writes it and returns its path. */
    make(): Promise<string>;
    /** Where its passes are kept when they belong to the film itself and go away with it. */
    keepIn?: string;
}

export type ReadFilm = (sensor: Sensor, film: ProofFilm, ask: SensorAsk) => Promise<Sensed>;

/** What makes a film the same film: what goes into ffmpeg, and its arguments without the paths. */
export function filmKey(...parts: readonly (string | Uint8Array)[]): string {
    const hash = createHash("sha256");

    for (const part of parts) {
        hash.update(part).update("|");
    }

    return hash.digest("hex").slice(0, 16);
}

const AWAY_MINUTES = 5;
/** Percent of the time that a pass works. */
const LOAD = { away: 60, here: 12 } as const;

/** A proof takes an hour of the whole Mac, which nobody may feel. What was read is kept, so it goes on from there. */
export class SomebodyIsHere extends Error {
    constructor() {
        super(`somebody used this Mac in the last ${AWAY_MINUTES} minutes`);
    }
}

interface FilmReaderOptions {
    /** One folder for each set. */
    set: string;
    /** Where a film stands while it is read. */
    folder: string;
    /** Goes on although somebody uses the Mac, with a low load. */
    isNow: boolean;
    signal?: AbortSignal;
    presence?: () => Promise<DeskPresence>;
}

export function openFilmReader({ set, folder, isNow, signal, presence = readDeskPresence }: FilmReaderOptions) {
    const kept = join(toolDataDir("video", "readout-passes"), set);
    const used = new Set<string>();
    const native = openSense(folder);
    const read: ReadFilm = async (sensor, film, ask) => {
        const name = `${sensor.id}-${passKey(sensor, { mark: film.key, ask })}.json`;
        const path = join(film.keepIn ?? kept, name);
        used.add(name);

        try {
            const saved = loadPass(path);

            if (saved) {
                return saved;
            }
        } catch (error) {
            logger.warn({ error, path }, "[measure] a kept pass cannot be read, so it is made again");
        }

        if (!isNow && !awayFromDesk(await presence(), AWAY_MINUTES, { unknown: "here" })) {
            throw new SomebodyIsHere();
        }

        const movie = await film.make();
        const maxLoad = isNow ? LOAD.here : LOAD.away;
        savePass(path, sensor, await sensor.run({ movie, ask, maxLoad, signal, sense: native.sense }));
        const saved = loadPass(path);

        if (!saved) {
            throw new Error(`the pass was not kept: ${path}`);
        }

        return saved;
    };
    return {
        read,
        close: native.close,
        /** After a whole run: what no film asked for belongs to films that are not made any more. */
        dropOthers(): void {
            // A set of sentences has no films.
            for (const name of existsSync(kept) ? readdirSync(kept) : []) {
                if (!used.has(name)) {
                    rmSync(join(kept, name));
                }
            }
        },
    };
}
