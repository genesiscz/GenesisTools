import type { FactsFile } from "../facts";
import { AWAY_SEC, type Beat, longestAway, type Span, secondsOf, usualIn } from "./beats";
import type { LayoutId } from "./layouts";
import { personsIn } from "./persons";
import { sameWindows } from "./wide-faults";
import { isAway, LEAST_SEC, spanOf, THERE } from "./wide-input";

/** The moments in the middle of a game in which his face is worth more of the picture. */

/** A look at the face in the middle of the game is no longer than this, and there is one for so many seconds of game. */
export const LOOK = { mostSec: 8, everySec: 10, last: 1.25, tries: 40 };
/** So much of the usual change of this stretch, and nothing of the game is missed behind a face. */
const CALM = 0.75;
/** While he only tells something, the game has to stand nearly still: somebody plays it. */
const TOLD = 0.4;
/** So much of a stretch he has to react or to speak. */
const WORTH = { reacts: 0.42, talks: 0.6 };

/** What plays without a cut in it. */
function withoutCuts(beats: readonly Beat[]): Span[] {
    const pieces: Span[] = [];

    for (const { fromSec, toSec } of beats) {
        const last = pieces.at(-1);

        if (last && fromSec - last.toSec < 0.05) {
            last.toSec = toSec;
        } else {
            pieces.push({ fromSec, toSec });
        }
    }

    return pieces;
}

export interface Look {
    from: number;
    to: number;
    layout: LayoutId;
    worth: number;
}

/** The moments of a stretch of the game that are worth a large face, the best first. */
export function looksIn(beats: readonly Beat[], facts: FactsFile): Look[] {
    const usual = usualIn(beats, ({ moves }) => moves);
    const looks: Look[] = [];

    for (let from = 0; from < beats.length; from++) {
        for (let to = from; to < beats.length; to++) {
            const own = beats.slice(from, to + 1);
            const seconds = secondsOf(own);
            const isBoard = own.every((beat) => beat.isBoard);
            const { camera } = own[0].scene.boxes;

            if (!camera || isAway(own[0]) || !sameWindows(own[own.length - 1].scene, own[0].scene)) {
                break;
            }

            if (seconds < LEAST_SEC || (seconds > LOOK.mostSec && !isBoard) || isAway(own[own.length - 1])) {
                continue;
            }

            const span = spanOf(own);
            const away = Math.max(...withoutCuts(own).map((piece) => longestAway(facts, piece, camera)));

            if (usualIn(own, ({ seen }) => seen) < THERE || away > AWAY_SEC) {
                continue;
            }

            const people = personsIn(facts, span, camera).length;
            const isCalm = usualIn(own, ({ moves }) => moves) <= CALM * usual;
            const reacts = usualIn(own, (beat) => beat.reacts);
            const talks = usualIn(own, (beat) => beat.talks);
            const isTold = usualIn(own, ({ moves }) => moves) <= TOLD * usual && talks >= WORTH.talks;
            // A longer look is calmer, and a stretch that ends on his face ends on the laugh.
            const long = (0.7 + 0.3 * Math.min(1, seconds / 6)) * (to === beats.length - 1 ? LOOK.last : 1);

            const isReaction = reacts >= WORTH.reacts;
            const add = (layout: LayoutId, worth: number) => looks.push({ from, to, layout, worth });

            if (people === 1 && isBoard) {
                add("face-beside", 1 + seconds / 100);
            } else if (people === 1 && (isReaction || own[0].scene.cutOut)) {
                add("face-beside", reacts * long);
            }

            // Beside one large face the game is still there, so that comes first where both can be.
            if (!isBoard && isCalm && (isReaction || isTold)) {
                add("face-fills", (people === 1 ? 0.9 : 1) * Math.max(reacts, 0.6 * talks) * long);
            }
        }
    }

    return looks.sort((a, b) => b.worth - a.worth);
}
