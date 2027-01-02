import { onClip } from "./clip-line";
import type { FactOf, FactsFile } from "./facts";
import { readSavedFacts, saveFacts, startOf } from "./facts";
import { hasOtherSeconds, MovieChangedError, movieMark } from "./movie-mark";
import { type NativeScanInput, runNativeScan } from "./native-scan";
import { NotScanned } from "./not-scanned";

export type Tracked = FactOf<"tracked">;

export interface Click {
    /** 0..1 of the source picture, from its top left corner. */
    x: number;
    y: number;
    atSec: number;
    /** The height of the thing, as a share of the picture's height. */
    size?: number;
    /** How long it is followed at most. */
    forSec?: number;
}

/** Two clicks on the same place and moment are one: the later one replaces the earlier. */
const SAME = { place: 0.03, sec: 0.3 };

/** "0.42,0.61,12.5": the place and the second of a click. */
export function parseClick(value: string): Pick<Click, "x" | "y" | "atSec"> {
    const [x, y, atSec, ...rest] = value.split(",").map((part) => (part.trim() === "" ? Number.NaN : Number(part)));

    if (rest.length > 0 || !(x >= 0 && x <= 1 && y >= 0 && y <= 1 && atSec >= 0)) {
        throw new Error(
            `"${value}" is no place: give x,y,seconds with x and y from 0 to 1 of the picture, for example 0.42,0.61,12.5`
        );
    }

    return { x, y, atSec };
}

/** The facts with this tracked thing in them, in place of an earlier click on the same spot. */
export function withTracked(facts: FactsFile, tracked: Tracked): FactsFile {
    const same = (fact: Tracked) =>
        Math.hypot(fact.x - tracked.x, fact.y - tracked.y) < SAME.place &&
        Math.abs(fact.fromSec - tracked.fromSec) < SAME.sec;
    return {
        ...facts,
        facts: [...facts.facts.filter((fact) => fact.kind !== "tracked" || !same(fact)), tracked].sort(
            (a, b) => startOf(a) - startOf(b)
        ),
    };
}

/** Facts that a scan made, with every thing that a person clicked on and that stands in the file now. */
export function withClicksOf(saved: FactsFile | undefined, facts: FactsFile): FactsFile {
    const clicks = saved?.facts.filter((fact) => fact.kind === "tracked") ?? [];
    return {
        ...facts,
        facts: [...facts.facts.filter((fact) => fact.kind !== "tracked"), ...clicks].sort(
            (a, b) => startOf(a) - startOf(b)
        ),
    };
}

/** Follows what stands under the click and saves its path with the facts of the clip. */
export async function trackThing(
    movie: string,
    click: Click,
    options: Partial<Pick<NativeScanInput, "maxLoad" | "signal">> = {}
): Promise<Tracked> {
    const before = readSavedFacts(movie);

    if (!before) {
        throw new NotScanned(movie);
    }

    if (click.atSec >= before.durationSec) {
        throw new Error(`The clip ends at ${before.durationSec.toFixed(1)} s, before ${click.atSec} s`);
    }

    const mark = movieMark(movie);
    const scan = await runNativeScan({
        maxLoad: 100,
        ...options,
        movie,
        sensors: ["track"],
        webcamBox: null,
        track: click,
    });
    const tracked = scan.facts.find((fact): fact is Tracked => fact.kind === "tracked");

    if (!tracked) {
        throw new Error("Nothing under that point could be followed. Click the middle of the thing, or give --size.");
    }

    // The scan may have run in between, so the file is read again before it is written.
    await onClip(movie, async () => {
        if (await hasOtherSeconds(movie, { mark, durationSec: before.durationSec }, options.signal)) {
            throw new MovieChangedError("The clip got longer while the thing was followed. Click it again.");
        }

        saveFacts(withTracked(readSavedFacts(movie) ?? before, tracked));
    });
    return tracked;
}

/** Forgets every click. The proposals that came from them go away with the next `propose`. */
export function forgetTracked(movie: string): number {
    const facts = readSavedFacts(movie);
    const kept = facts?.facts.filter((fact) => fact.kind !== "tracked") ?? [];

    if (!facts || kept.length === facts.facts.length) {
        return 0;
    }

    saveFacts({ ...facts, facts: kept });
    return facts.facts.length - kept.length;
}
