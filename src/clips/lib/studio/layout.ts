import type { SpokenWord } from "@genesiscz/utils/ai/types";
import type { Stretch } from "@genesiscz/utils/recording-editor/retime-source";
import type { StudioVideo } from "./types";

export const FPS = 30;
const GAP_SEC = 0.18;
const LEAST_GAP_SEC = 0.06;
const MOST_QUIET_SEC = 0.6;
/** The last picture stays, so that a viewer can read it before the video starts again. */
const LAST_HOLD_SEC = 0.7;
/** A picture that shows for less than this is a flash. */
const LEAST_SHOT_SEC = 0.4;
const frameUs = (frame: number) => Math.round((frame * 1e6) / FPS);
const framesOf = (us: number) => Math.round((us * FPS) / 1e6);

export interface PlacedScene {
    id: string;
    fromUs: number;
    toUs: number;
    shots: Array<{ id: string; fromFrame: number; frames: number }>;
    /** The words on the clock of the movie, for the captions. */
    words: SpokenWord[];
}
/**
 * Puts the sentences one after the other, on whole frames. A shot begins with its word. A new voice that fits the old
 * place of its sentence keeps it, so nothing in the movie moves; only one that does not fit moves what comes after it.
 */
export function placeScenes(
    scenes: ReadonlyArray<{
        id: string;
        seconds: number;
        words: readonly SpokenWord[];
        /** When each shot begins inside the sentence. The first one begins with it. */
        shots: ReadonlyArray<{ id: string; atSec: number }>;
    }>,
    old: NonNullable<StudioVideo["built"]>["scenes"] = []
): PlacedScene[] {
    let start = 0;
    return scenes.map(({ id, seconds, words, shots }, place) => {
        const from = start;
        const before = old.find((scene) => scene.id === id);
        const had = before ? framesOf(before.toUs - before.fromUs) : 0;
        const quiet = place === scenes.length - 1 ? LAST_HOLD_SEC : GAP_SEC;
        const most = (seconds + MOST_QUIET_SEC - GAP_SEC + quiet) * FPS;
        const fits = Math.ceil((seconds + quiet - GAP_SEC + LEAST_GAP_SEC) * FPS) <= had && had <= most;
        const frames = fits ? had : Math.ceil((seconds + quiet) * FPS);
        start += frames;
        const starts = shots.map(({ atSec }, index) => (index === 0 ? 0 : Math.round(atSec * FPS)));
        const short = shots.find(
            (_, index) => ((starts[index + 1] ?? frames) - (starts[index] ?? 0)) / FPS < LEAST_SHOT_SEC
        );

        if (short) {
            throw new Error(
                `The shot ${short.id} of the sentence ${id} would show for less than ${LEAST_SHOT_SEC} s. Let it begin at another word.`
            );
        }

        const shift = from / FPS;
        return {
            id,
            fromUs: frameUs(from),
            toUs: frameUs(from + frames),
            shots: shots.map((shot, index) => ({
                id: shot.id,
                fromFrame: from + (starts[index] ?? 0),
                frames: (starts[index + 1] ?? frames) - (starts[index] ?? 0),
            })),
            words: words.map((word) => ({ ...word, start: word.start + shift, end: word.end + shift })),
        };
    });
}

/** What changed between the movie that is there and the new one, for retimeSource. */
export function stretchesOf(
    old: NonNullable<StudioVideo["built"]>["scenes"],
    next: ReadonlyArray<PlacedScene & { say: string }>
): Stretch[] {
    const kept: Stretch[] = next.map(({ id, fromUs, toUs, say }) => {
        const before = old.find((scene) => scene.id === id);
        return {
            was: before ? [before.fromUs, before.toUs] : null,
            now: [fromUs, toUs],
            ...(before && before.say !== say ? { newWords: true } : {}),
        };
    });
    const gone: Stretch[] = old
        .filter((scene) => !next.some(({ id }) => id === scene.id))
        .map(({ fromUs, toUs }) => ({ was: [fromUs, toUs], now: null }));
    return [...kept, ...gone];
}
