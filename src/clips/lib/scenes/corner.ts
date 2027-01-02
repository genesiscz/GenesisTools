import { middleOf, place, WHOLE } from "../crop";
import { type Box, factsOf } from "../facts";
import { boardsIn, during, gameLines } from "../game-view";
import { motionIn } from "../motion";
import { type ArrangeInput, type PlacedPart, placedOn } from "./arrange";

/** Where a small window stands on the game: in the corner in which it hides the least. */

/** Room to the edge of the picture, as a share of its shorter side. */
const EDGE = 0.045;
/** What a corner costs. Captions and the note with a name stand low, so a lower corner is only the last way out. */
const COST = { otherSide: 0.1, middle: 0.3, low: 0.6, hidden: 1, face: 1.5, moving: 0.3 };

const shared = (a: Box, b: Box) =>
    Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

/** The part of the source that shows under a place of the finished picture. */
function sourceUnder(at: Box, { source, canvas }: PlacedPart): Box {
    return {
        x: source.x + ((at.x - canvas.x) / canvas.width) * source.width,
        y: source.y + ((at.y - canvas.y) / canvas.height) * source.height,
        width: (at.width / canvas.width) * source.width,
        height: (at.height / canvas.height) * source.height,
    };
}

/** The middle of a window of this size in the best corner. */
export function cornerFor(
    { width, height }: { width: number; height: number },
    { boxes, facts, span, canvas }: ArrangeInput,
    below: readonly PlacedPart[]
): { x: number; y: number } {
    const game = below.find(({ part }) => part === "game");
    const windows = [boxes.camera, boxes["camera-2"]].flatMap((box) => (box ? [box] : []));
    const isRight = middleOf(boxes.camera ?? WHOLE).x >= 0.5;
    const edge = EDGE * Math.min(canvas.width, canvas.height);
    const xs = [edge / canvas.width, 1 - edge / canvas.width - width];
    const ys = [edge / canvas.height, 1 - edge / canvas.height - height];
    const read = [
        ...during(gameLines(facts, windows), span).map(({ box }) => box),
        ...boardsIn(facts, span, windows).map(({ box }) => box),
    ].flatMap((box) => placedOn(below, box, "game") ?? []);
    // The people of the game: who plays it follows one of them.
    const people = factsOf(facts, "other-face")
        .filter(({ atSec }) => atSec >= span.fromSec && atSec <= span.toSec)
        .flatMap(({ box }) => placedOn(below, box, "game") ?? []);
    // Who plays stands in the middle of his game. Where the picture leaves the window of the stream out, that middle is
    // no longer in the middle, and the window goes to the side with more room.
    const middle = (game && placedOn(below, { x: 0.5, y: 0.5, width: 0, height: 0 }, "game")?.x) ?? 0.5;
    const usual = game ? motionIn(facts, game.source, span.fromSec, span.toSec) : 0;
    const corners = ys.flatMap((y, low) =>
        xs.map((x, right) => {
            const at = { x, y, width, height };
            const hidden = read.reduce((sum, box) => sum + shared(at, box) / (box.width * box.height), 0);
            const faces = people.filter((box) => shared(at, box) > 0.3 * box.width * box.height).length;
            const moves = game ? motionIn(facts, sourceUnder(at, game), span.fromSec, span.toSec) : 0;
            const cost =
                (Boolean(right) === isRight ? 0 : COST.otherSide) +
                (Math.abs(x + width / 2 - middle) < Math.abs(1 - x - width / 2 - middle) - 0.05 ? COST.middle : 0) +
                low * COST.low +
                COST.hidden * hidden +
                (people.length > 0 ? (COST.face * faces) / people.length : 0) +
                (usual > 0 ? COST.moving * Math.min(1, moves / usual - 1) : 0);
            return { x: place(x + width / 2), y: place(y + height / 2), cost };
        })
    );
    const [best] = corners.sort((a, b) => a.cost - b.cost);
    return { x: best.x, y: best.y };
}
