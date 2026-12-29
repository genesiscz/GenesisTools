import { faceEvidence } from "./face-evidence";
import type { SignalInput } from "./types";

/**
 * Of the 45 strongest moments that no viewer had clipped, 21 were not his voice: a film he watched, the film of an
 * alert, a character of the game (six recordings, 2026-12-28). His face cannot prove that it is him, because he talks
 * all the time, but a face that does not move shows that it is somebody else. While he watches something, a voice that
 * no face confirms is taken for one of the film.
 */
export type Whose = "his" | "another" | "film" | "unseen";

const LEAST_FRAMES = 3;
const CALM = { mouth: 1.2, smile: 1.2, talks: 0.06 };
/** What is left of the score of a voice that is not his. */
const NOT_HIS = 0.4;

export const shareOf = (whose: Whose) => (whose === "his" || whose === "unseen" ? 1 : NOT_HIS);

/** The signals that a voice has to wait for before it can ask whose it is. */
export const VOICE_ASKS = ["watching"] as const;

export function whoseVoice(
    { picture, of }: Pick<SignalInput, "picture" | "of">,
    fromSec: number,
    toSec: number
): Whose {
    const face = faceEvidence({ picture, fromSec: fromSec - 0.4, toSec: toSec + 0.4 });
    const isFilm = of("watching").some((span) => span.fromSec <= toSec && span.toSec >= fromSec);

    if (face.count < LEAST_FRAMES) {
        return isFilm ? "film" : "unseen";
    }

    const moves = (face.mouth ?? 0) >= CALM.mouth || (face.smile ?? 0) >= CALM.smile || (face.talks ?? 0) >= CALM.talks;

    if (moves) {
        return "his";
    }

    // A face that nobody could compare with his usual is not a calm one.
    if (face.mouth === null || face.smile === null || face.talks === null) {
        return isFilm ? "film" : "unseen";
    }

    return isFilm ? "film" : "another";
}

/** "he screams", "somebody screams, but his face stays calm": `does` is what the voice does. */
export function sayWhose(whose: Whose, does: string): string {
    return {
        his: `he ${does}`,
        unseen: `somebody ${does}`,
        another: `somebody ${does}, but his face stays calm`,
        film: `somebody ${does} in what he watches`,
    }[whose];
}
