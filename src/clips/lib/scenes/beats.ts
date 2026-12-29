import { middleOf } from "../crop";
import { type Box, type FactsFile, factsOf } from "../facts";
import { boardsIn } from "../game-view";
import { motionBeside } from "../motion";
import { phrasesOf } from "../phrases";
import { smallCameras } from "./arrange";
import { headFactsIn } from "./persons";
import { readingsFor } from "./side-by-side";
import type { SceneSpan } from "./spans";
import { AHEAD_SEC } from "./speaker";
import { BOARD_LINES } from "./wide-game";

/**
 * A clip in pieces of one sentence or one silence, and what happens in each of them. A calm layout changes only at a
 * border of these pieces: where the scene changes, where a sentence ends, where the clip is cut, or where he leaves his
 * camera and comes back.
 */

export interface Span {
    fromSec: number;
    toSec: number;
}

export interface Beat extends Span {
    scene: SceneSpan;
    /** The share of the looks at his camera that show a head. */
    seen: number;
    /** 0..1: how much he laughs, shouts or hides his face, by his voice and by his picture. */
    reacts: number;
    /** The share of the time in which somebody speaks. */
    talks: number;
    /** How much the game changes beside the cameras, in grey levels. Null: nobody measured it. */
    moves: number | null;
    /** A board of the game is open: it is there to be read. */
    isBoard: boolean;
}

/** Two borders that are nearer than this are one. */
const NEAR_SEC = 0.35;
/** Without a head for longer than this he is away, and nobody only blinked. */
export const AWAY_SEC = 1.2;
/** Where nobody wrote the words down, a sentence ends where the sound goes down. */
const QUIET = { below: -0.4, around: 2 };
/** Two sentences that follow this fast are one speech. */
const SPEECH_GAP_SEC = 0.8;
const STEP_SEC = 0.25;
/** What says that he reacts, and how much each sign counts for. */
const SIGNS: Readonly<Record<string, number>> = {
    laugh: 1,
    scream: 1,
    shout: 0.8,
    gasp: 0.8,
    cry: 0.8,
    jump: 0.8,
    "shoulder-shake": 0.8,
    "arms-up": 0.8,
    "fall-back": 0.8,
    "mouth-shock": 0.8,
    "hand-face": 0.7,
    "eyes-wide": 0.6,
    smile: 0.6,
};

export const secondsOf = (spans: readonly Span[]): number =>
    spans.reduce((sum, { fromSec, toSec }) => sum + toSec - fromSec, 0);
const shared = (a: Span, b: Span) => Math.max(0, Math.min(a.toSec, b.toSec) - Math.max(a.fromSec, b.fromSec));

export const windowsOf = ({ boxes }: Pick<SceneSpan, "boxes">): Box[] => smallCameras(boxes);

/** The seconds at which a head was seen in his camera. */
function looksAt(facts: FactsFile, span: Span, camera: Box | null | undefined): number[] {
    const seen = camera ? headFactsIn(facts, span, camera).map(({ atSec }) => atSec) : [];
    return [...new Set(seen)].sort((a, b) => a - b);
}

/** The longest time of a stretch without a head in his camera. */
export function longestAway(facts: FactsFile, span: Span, camera: Box): number {
    const times = [span.fromSec, ...looksAt(facts, span, camera), span.toSec];
    return Math.max(...times.slice(1).map((atSec, index) => atSec - times[index]));
}

/** Where a sentence starts or ends. */
function sentenceEnds(facts: FactsFile): number[] {
    const words = [...factsOf(facts, "word")].sort((a, b) => a.fromSec - b.fromSec);

    if (words.length > 0) {
        return phrasesOf(words).flatMap((phrase) => [
            phrase[0].fromSec - AHEAD_SEC,
            phrase.at(-1)?.toSec ?? phrase[0].toSec,
        ]);
    }

    const levels = factsOf(facts, "loudness");
    return levels
        .filter(({ z }, index) => {
            const around = levels.slice(Math.max(0, index - QUIET.around), index + QUIET.around + 1);
            return z <= QUIET.below && around.every((other) => other.z >= z);
        })
        .map(({ atSec }) => atSec);
}

/** Where he leaves his camera, and where he is back. */
function comesAndGoes(facts: FactsFile, scene: SceneSpan): number[] {
    // With the ends of the scene: he can come late, or leave and stay away.
    const times = [scene.fromSec, ...looksAt(facts, scene, scene.boxes.camera), scene.toSec];
    return times.flatMap((atSec, index) => {
        const next = times[index + 1];
        return next !== undefined && next - atSec > AWAY_SEC ? [atSec + STEP_SEC, next] : [];
    });
}

function reactsIn(facts: FactsFile, span: Span): number {
    const signs = [
        ...factsOf(facts, "sound").flatMap(({ label, score, ...times }) =>
            label === "laugh" || label === "shout" ? [{ ...times, weight: score * SIGNS[label] }] : []
        ),
        ...factsOf(facts, "signal").flatMap(({ id, score, ...times }) =>
            SIGNS[id] ? [{ ...times, weight: score * SIGNS[id] }] : []
        ),
    ].filter((sign) => shared(sign, span) > 0);
    const steps = Math.max(1, Math.round((span.toSec - span.fromSec) / STEP_SEC));
    const each = Array.from({ length: steps }, (_, index) => {
        const atSec = span.fromSec + ((index + 0.5) * (span.toSec - span.fromSec)) / steps;
        return Math.max(
            0,
            ...signs.filter(({ fromSec, toSec }) => atSec >= fromSec && atSec <= toSec).map(({ weight }) => weight)
        );
    });
    return each.reduce((sum, value) => sum + value, 0) / steps;
}

function speechIn(facts: FactsFile): Span[] {
    const list: Span[] = [];

    for (const { fromSec, toSec } of [...factsOf(facts, "word")].sort((a, b) => a.fromSec - b.fromSec)) {
        const last = list.at(-1);

        if (last && fromSec - last.toSec <= SPEECH_GAP_SEC) {
            last.toSec = Math.max(last.toSec, toSec);
        } else {
            list.push({ fromSec, toSec });
        }
    }

    return list;
}

/** What plays of the clip, sentence by sentence, in the order of the stream. */
export function beatsOf({
    facts,
    scenes,
    kept,
}: {
    facts: FactsFile;
    scenes: readonly SceneSpan[];
    kept: readonly Span[];
}): Beat[] {
    const ends = sentenceEnds(facts);
    const speech = speechIn(facts);
    return scenes.flatMap((scene) => {
        const windows = windowsOf(scene);
        const inner = [...ends, ...comesAndGoes(facts, scene)].sort((a, b) => a - b);
        return [...kept]
            .sort((a, b) => a.fromSec - b.fromSec)
            .flatMap((piece) => {
                const from = Math.max(piece.fromSec, scene.fromSec);
                const to = Math.min(piece.toSec, scene.toSec);

                if (to - from <= 0) {
                    return [];
                }

                const cuts = [from];

                for (const at of inner) {
                    if (at - cuts[cuts.length - 1] >= NEAR_SEC && to - at >= NEAR_SEC) {
                        cuts.push(at);
                    }
                }

                return cuts.map((fromSec, index): Beat => {
                    const span = { fromSec, toSec: cuts[index + 1] ?? to };
                    const seconds = span.toSec - span.fromSec;
                    const looks = looksAt(facts, span, scene.boxes.camera).length;
                    return {
                        ...span,
                        scene,
                        seen: Math.min(1, looks / Math.max(1, Math.floor(readingsFor(facts, seconds)))),
                        reacts: reactsIn(facts, span),
                        talks: speech.reduce((sum, part) => sum + shared(part, span), 0) / seconds,
                        moves: motionBeside(facts, span, windows),
                        isBoard: boardsIn(facts, span, windows, BOARD_LINES).some(
                            (board) => shared(board, span) > seconds / 2
                        ),
                    };
                });
            });
    });
}

/** The mean of a value over some pieces, by how long each one plays. */
export function usualIn(beats: readonly Beat[], of: (beat: Beat) => number | null): number {
    const known = beats.flatMap((beat) => {
        const value = of(beat);
        return value === null ? [] : [{ value, seconds: beat.toSec - beat.fromSec }];
    });
    const seconds = known.reduce((sum, item) => sum + item.seconds, 0);
    return seconds > 0 ? known.reduce((sum, item) => sum + item.value * item.seconds, 0) / seconds : 0;
}

/** Whether a head stands inside of a part of the source, with the hair and the chin. */
export function holdsHead(crop: Box, camera: Box, head: Box): boolean {
    const spare = 0.1 * head.height;
    const { x } = middleOf(head);
    // What lies outside of the camera is not in the stream, so no layout can cut it.
    const top = Math.max(camera.y, head.y - spare);
    const bottom = Math.min(camera.y + camera.height, head.y + head.height);
    return x >= crop.x && x <= crop.x + crop.width && top >= crop.y - spare && bottom <= crop.y + crop.height + spare;
}
