import type { Box, FactsFile } from "./facts";
import { factsOf, startOf } from "./facts";
import { during, type GameLine } from "./game-view";
import { motionIn } from "./motion";

/** A stretch of a stacked scene in which one of the two pictures is the large one. */
export interface Beat {
    fromSec: number;
    toSec: number;
    large: "face" | "game";
}

export interface BreathingValues {
    /** The share of the height that the face has while it is the large one. */
    face: number;
    /** The share of the height that the face has while the game is the large one. */
    game: number;
    /** How long the seam takes to its new place. */
    moveSec: number;
    /** No size stays for less than this, so the layout never changes twice in a short time. */
    leastSec: number;
    /** What makes the face large: only words, or a laugh too. */
    growsOn: "talk" | "talk-and-laugh";
}

/** What a person can want another way about the layout that breathes, and what it is when he has chosen nothing. */
export const BREATHING: BreathingValues = { face: 0.5, game: 0.26, moveSec: 0.7, leastSec: 4, growsOn: "talk" };

const STEP_SEC = 0.5;
const WINDOW_SEC = 1.2;
const MIN_FRAMES = 4;
/**
 * How far the opening of the mouth varies in about a second. Real scans: a closed or a still mouth 0.01 to 0.04,
 * speech 0.06 to 0.3, also in a small webcam window.
 */
const LIPS_MOVE = 0.055;
/** A game that changes less than this in half a second (grey levels of 255) shows nothing that needs the room. */
const GAME_MOVES = 0.6;
/** A laugh that the sound classifier hears this clearly moves the lips without a word. */
const SURE_LAUGH = 0.5;
/** A pause in the words this close to the switch is the better moment for it. */
const NEAR_EDGE_SEC = 1;
const PAUSE_SEC = 0.25;

const spread = (values: readonly number[]) => {
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
};

/** Whether the lips move around a moment; undefined when they were not seen often enough. */
export function lipsMove(facts: FactsFile, atSec: number): boolean | undefined {
    const seen = factsOf(facts, "head").flatMap(({ atSec: at, mouthOpen }) =>
        mouthOpen === null || Math.abs(at - atSec) > WINDOW_SEC / 2 ? [] : [mouthOpen]
    );
    return seen.length >= MIN_FRAMES ? spread(seen) >= LIPS_MOVE : undefined;
}

/** The start of the first word after a pause that is close to a moment, so that no layout changes inside a sentence. */
function sentenceEdge(facts: FactsFile, atSec: number): number {
    const words = factsOf(facts, "word").sort((a, b) => startOf(a) - startOf(b));
    const edges = words
        .filter((word, index) => word.fromSec - (words[index - 1]?.toSec ?? Number.NEGATIVE_INFINITY) >= PAUSE_SEC)
        .map((word) => word.fromSec)
        .filter((edge) => Math.abs(edge - atSec) <= NEAR_EDGE_SEC)
        .sort((a, b) => Math.abs(a - atSec) - Math.abs(b - atSec));
    return edges[0] ?? atSec;
}

/** Takes the shortest beat out until none is too short; its neighbours are the same kind, so they become one. */
function calm(beats: Beat[], leastSec: number): Beat[] {
    const list = [...beats];

    while (list.length > 1) {
        const short = list.reduce((a, b) => (b.toSec - b.fromSec < a.toSec - a.fromSec ? b : a));

        if (short.toSec - short.fromSec >= leastSec) {
            break;
        }

        const index = list.indexOf(short);
        const before = list[index - 1];
        const after = list[index + 1];
        const joined: Beat = {
            large: (before ?? after).large,
            fromSec: before?.fromSec ?? short.fromSec,
            toSec: after?.toSec ?? short.toSec,
        };
        list.splice(before ? index - 1 : index, (before ? 1 : 0) + 1 + (after ? 1 : 0), joined);
    }

    return list;
}

/**
 * The face is large while he talks or while a long line of the game stands there, and the game while he is quiet and
 * something moves in it. No beats when one of
 * the two holds for the whole scene, or when the lips were not seen.
 */
export function breathingBeats(
    facts: FactsFile,
    scene: { fromSec: number; toSec: number },
    { game, long = [], values = BREATHING }: { game: Box; long?: readonly GameLine[]; values?: BreathingValues }
): Beat[] {
    const beats: Beat[] = [];
    const laughs =
        values.growsOn === "talk"
            ? factsOf(facts, "sound").filter(({ label, score }) => label === "laugh" && score >= SURE_LAUGH)
            : [];

    for (let atSec = scene.fromSec; atSec < scene.toSec; atSec += STEP_SEC) {
        const middle = atSec + STEP_SEC / 2;
        // The window of the lips reaches into a laugh before it starts, and out of it after it has ended.
        const isLaugh = laughs.some(
            ({ fromSec, toSec }) => middle >= fromSec - WINDOW_SEC / 2 && middle < toSec + WINDOW_SEC / 2
        );
        const talks = isLaugh ? undefined : lipsMove(facts, middle);
        const last = beats.at(-1);
        const plays = talks === false && motionIn(facts, game, middle - 1, middle + 1) >= GAME_MOVES;
        const reads = during(long, { fromSec: atSec, toSec: atSec + STEP_SEC }).length > 0;
        const large = talks || reads ? "face" : plays ? "game" : last?.large;

        if (last && (large === undefined || large === last.large)) {
            last.toSec = Math.min(scene.toSec, atSec + STEP_SEC);
        } else if (large) {
            beats.push({
                large,
                fromSec: last ? atSec : scene.fromSec,
                toSec: Math.min(scene.toSec, atSec + STEP_SEC),
            });
        }
    }

    const settled = calm(beats, values.leastSec);

    if (settled.length < 2) {
        return [];
    }

    // The window of the lips sees the first word half a second early, so the face is there when he starts.
    const cuts: number[] = [];

    for (const [index, beat] of settled.slice(1).entries()) {
        const edge = Math.round(sentenceEdge(facts, beat.fromSec) * 1000) / 1000;
        const before = cuts.at(-1) ?? scene.fromSec;
        const after = settled[index + 2]?.fromSec ?? scene.toSec;
        // A sentence edge that would leave one side shorter than a size may stay is not taken.
        const isLongEnough = edge - before >= values.leastSec && after - edge >= values.leastSec;
        cuts.push(isLongEnough ? edge : beat.fromSec);
    }

    return settled.map((beat, index) => ({
        large: beat.large,
        fromSec: index === 0 ? scene.fromSec : cuts[index - 1],
        toSec: cuts[index] ?? scene.toSec,
    }));
}
