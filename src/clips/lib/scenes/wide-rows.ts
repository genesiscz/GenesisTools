import { windowIn } from "../layout";
import { type Beat, secondsOf } from "./beats";
import { isAway, LEAST_SEC, type WidePlanInput } from "./wide-input";

/** Whether the game or his face is worth looking at, beat by beat, and the long stretches that follow from it. */

/** Grey levels. Nothing of the game moves: a menu, a blur, the picture of a pause. */
const STILL = 0.6;

/** What a beat asks for by itself: his face, the game, or the stream as it is. */
export type Asks = "face" | "game" | "stream";

export interface Row {
    asks: Asks;
    beats: Beat[];
}

function asks(beat: Beat, { look, likes = [], may, scenes }: WidePlanInput): Asks {
    const { scene } = beat;
    const middle = (beat.fromSec + beat.toSec) / 2;
    const liked = likes.find(({ fromSec, toSec }) => middle >= fromSec && middle < toSec)?.layout;

    if (!may(middle) || look?.layout === "whole" || liked === "as-streamed") {
        return "stream";
    }

    if (!scene.boxes.camera) {
        return "game";
    }

    // A camera that fills the picture, or a guess that is no window, leaves nothing to lay out.
    if (!windowIn(scenes, scene)) {
        return "stream";
    }

    if (isAway(beat)) {
        return "game";
    }

    const isStill = beat.moves !== null && beat.moves <= STILL && !beat.isBoard;
    return scene.paused || isStill || liked === "face-fills" || look?.layout === "face" ? "face" : "game";
}

/** Beats in a row with the same answer. */
function rowsOf(beats: readonly Beat[], input: WidePlanInput): Row[] {
    const rows: Row[] = [];

    for (const beat of beats) {
        const last = rows.at(-1);
        const asked = asks(beat, input);
        // A beat that is too short to be measured says nothing against the one before it.
        const own = asked === "game" && beat.moves === null && last && !isAway(beat) ? last.asks : asked;

        if (last && last.asks === own) {
            last.beats.push(beat);
        } else {
            rows.push({ asks: own, beats: [beat] });
        }
    }

    return rows;
}

/** The rows without the ones that are too short: each of those joins what is around it. */
function calmed(rows: Row[]): Row[] {
    const list = rows.map((row) => ({ ...row, beats: [...row.beats] }));

    while (list.length > 1) {
        const short = list
            .map((row, index) => ({ index, seconds: secondsOf(row.beats) }))
            .filter(({ seconds }) => seconds < LEAST_SEC)
            .sort((a, b) => a.seconds - b.seconds)[0];

        if (!short) {
            break;
        }

        const { index } = short;
        const [before, after] = [list[index - 1], list[index + 1]];
        // His large picture never shows an empty chair, so what is short beside it takes from it and not the other way.
        const into =
            before && after ? (secondsOf(before.beats) >= secondsOf(after.beats) ? before : after) : (before ?? after);
        const isEmpty = into.asks === "face" && list[index].beats.some(isAway);
        into.asks = isEmpty && secondsOf(list[index].beats) > 1.5 ? "game" : into.asks;
        into.beats = into === before ? [...before.beats, ...list[index].beats] : [...list[index].beats, ...into.beats];
        list.splice(index, 1);

        // Two rows that touch now and say the same are one.
        for (let at = list.length - 1; at > 0; at--) {
            if (list[at].asks === list[at - 1].asks) {
                list[at - 1].beats.push(...list[at].beats);
                list.splice(at, 1);
            }
        }
    }

    return list;
}

export const longRowsOf = (beats: readonly Beat[], input: WidePlanInput): Row[] => calmed(rowsOf(beats, input));
