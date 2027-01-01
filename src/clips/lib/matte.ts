import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { matteNameFor } from "@genesiscz/utils/recording-editor/behind";
import { z } from "zod";
import { type Box, type FactOf, type FactsFile, factsOf, startOf } from "./facts";
import { readJsonFile } from "./json-file";
import { isWebcam } from "./layout";
import { assertRan, type NativeScan, type NativeScanInput, runNativeScan } from "./native-scan";

/** A stretch of the clip and the part of the picture in which the person is looked for. */
export interface MatteSpan {
    fromSec: number;
    toSec: number;
    box: Box;
}

export const MATTE_SENSOR = { id: "matte", version: 1 } as const;

const WHOLE: Box = { x: 0, y: 0, width: 1, height: 1 };
/** A face this wide belongs to a person who fills the picture. A smaller one can be a face of the game. */
const MIN_FACE = 0.08;
const SHORTEST_SEC = 0.3;

export function mattePathFor(movie: string): string {
    return join(dirname(movie), matteNameFor(movie));
}

/** The grey movie of the cut-out, which the file beside the clip names; null when nobody was cut out. */
export function matteMovieOf(movie: string): string | null {
    const file = readJsonFile(mattePathFor(movie), z.object({ movie: z.string() }));
    const grey = file && join(dirname(movie), basename(file.movie));
    return grey && existsSync(grey) ? grey : null;
}

/**
 * The webcam window while it shows, and the whole picture while a person fills it. Nothing else: a mask of the whole
 * picture takes a dial of the game for a person.
 */
export function matteSpans(facts: FactsFile): MatteSpan[] {
    const windows = factsOf(facts, "webcam-box")
        .filter(isWebcam)
        .sort((a, b) => a.fromSec - b.fromSec);
    const spans: MatteSpan[] = [];
    let at = 0;
    const whole = (fromSec: number, toSec: number) => {
        const widths = factsOf(facts, "head")
            .filter((head) => head.atSec >= fromSec && head.atSec < toSec)
            .map((head) => head.box.width)
            .sort((a, b) => a - b);

        if (toSec - fromSec >= SHORTEST_SEC && (widths[Math.floor(widths.length / 2)] ?? 0) >= MIN_FACE) {
            spans.push({ fromSec, toSec, box: WHOLE });
        }
    };

    for (const { fromSec, toSec, box } of windows) {
        if (fromSec < at) {
            continue;
        }

        whole(at, fromSec);
        spans.push({ fromSec, toSec, box });
        at = toSec;
    }

    whole(at, facts.durationSec);
    return spans;
}

/** Whether the mask holds still from one moment to another. Without a matte it never does. */
export function steadyMatte(facts: FactsFile, fromSec: number, toSec: number): FactOf<"matte"> | undefined {
    return factsOf(facts, "matte").find((fact) => fact.fromSec <= fromSec && fact.toSec >= toSec);
}

/** The names under which a matte is made before it takes the place of the old one. `empty`: there is nobody to cut out. */
function freshMatte(movie: string, empty: boolean) {
    const path = mattePathFor(movie);
    const fresh = join(dirname(path), `new.${basename(path)}`);
    const grey = (file: string) => file.replace(/\.json$/u, ".mov");
    return {
        fresh,
        place: () => {
            if (empty) {
                for (const file of [path, grey(path)]) {
                    rmSync(file, { force: true });
                }

                return;
            }

            const made = readJsonFile(fresh, z.looseObject({ movie: z.string() }));

            if (made && existsSync(grey(fresh))) {
                // The old file names the movie that changes now, so it goes first. A stop in between leaves no matte.
                rmSync(path, { force: true });
                renameSync(grey(fresh), grey(path));
                writeFileSync(`${path}.next`, SafeJSON.stringify({ ...made, movie: basename(grey(path)) }, null, 2));
                renameSync(`${path}.next`, path);
            }
        },
        drop: () => {
            // The third is what a stopped scan leaves of the movie that it was writing.
            for (const file of [fresh, grey(fresh), grey(fresh).replace(/\.mov$/u, ".part.mov")]) {
                rmSync(file, { force: true });
            }
        },
    };
}

/**
 * Writes the person of the clip as a grey movie and answers the facts with the stretches that hold still. The movie
 * stands beside the clip only after `place`, and `drop` removes what was not placed.
 */
export async function makeMatte(
    facts: FactsFile,
    options: Pick<NativeScanInput, "maxLoad" | "onProgress" | "signal">
): Promise<{ facts: FactsFile; native: NativeScan["stats"] | null; place: () => void; drop: () => void }> {
    const spans = matteSpans(facts);
    const made = freshMatte(facts.movie, spans.length === 0);
    let scan: NativeScan | undefined;

    try {
        if (spans.length > 0) {
            scan = await runNativeScan({
                ...options,
                movie: facts.movie,
                sensors: ["matte"],
                webcamBox: null,
                matte: { path: made.fresh, spans },
            });
            assertRan(scan, "matte", "The mask of the person");
        }
    } catch (error) {
        made.drop();
        throw error;
    }

    return {
        place: made.place,
        drop: made.drop,
        native: scan?.stats ?? null,
        facts: {
            ...facts,
            sensors: [...facts.sensors.filter((done) => done.id !== MATTE_SENSOR.id), MATTE_SENSOR],
            facts: [...facts.facts.filter((fact) => fact.kind !== "matte"), ...(scan?.facts ?? [])].sort(
                (a, b) => startOf(a) - startOf(b)
            ),
        },
    };
}
