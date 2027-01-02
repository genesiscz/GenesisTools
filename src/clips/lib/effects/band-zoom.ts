import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { clamp, nearer } from "../crop";
import type { Box, FactsFile } from "../facts";
import { cameraPart, type LayoutSpan, partsOf } from "../layout";
import { isPerson } from "../scenes/layouts";
import { personsIn, reachOfAll } from "../scenes/persons";

type LayerKey = NonNullable<Extract<EditOp, { op: "layerAdd" }>["track"]>[number];
type Band = ReturnType<typeof partsOf>[number];
interface Point {
    x: number;
    y: number;
}

interface Reach {
    x: number;
    width: number;
}

const KEYS_PER_SEC = 20;
const HOLD_KEYS_PER_SEC = 5;

/**
 * The camera when it shares the picture with something else, or of two people the half of the one whose face this is.
 * Alone it has the whole picture, and this gives null.
 */
export const cameraBand = (span: LayoutSpan | undefined, face?: Box): Band | null =>
    partsOf(span).length > 1 ? cameraPart(span, face) : null;

/** The point of the recording that shows at a place of the picture, or null when the place is not in this part. */
export function pointIn({ source, canvas }: Band, { x, y }: Point): Point | null {
    const across = (x - canvas.x) / canvas.width;
    const down = (y - canvas.y) / canvas.height;
    const isInside = across >= 0 && across <= 1 && down >= 0 && down <= 1;
    return isInside ? { x: source.x + across * source.width, y: source.y + down * source.height } : null;
}

/** The part with a camera that a place of the picture stands in. */
export const bandAt = (span: LayoutSpan | undefined, place: Point): Band | null =>
    partsOf(span).find((band) => isPerson(band.part) && pointIn(band, place)) ?? cameraBand(span);

/** From where to where the heads of two and more people reach who share one camera. Null: he is alone in it. */
export function everybodyIn(facts: FactsFile, span: LayoutSpan, { part, source }: Band): Reach | null {
    const persons = isPerson(part) ? [] : personsIn(facts, span, source);
    return persons.length > 1 ? reachOfAll(persons) : null;
}

/** The place nearest to a face from which a picture this wide still shows everybody. */
export const holding = ({ x, y }: Point, all: Reach, width: number): Point =>
    width <= all.width
        ? { x: all.x + all.width / 2, y }
        : { x: clamp(x, all.x + all.width - width / 2, all.x + width / 2), y };

const round = (value: number) => Math.round(value * 1e5) / 1e5;
const between = (from: Box, to: Box, share: number): Box => {
    const on = (side: keyof Box) => round(from[side] + (to[side] - from[side]) * share);
    return { x: on("x"), y: on("y"), width: on("width"), height: on("height") };
};

/**
 * A zoom that stays in the camera's part. A zoom of the whole canvas would push the edge between the face and the game
 * down and up again, and cut what is written in the game.
 */
export function bandZoom({
    band,
    face,
    scale,
    from,
    to,
    easeInSec,
    easeOutSec,
    faceAt = () => face,
    aboveFace = 0,
}: {
    band: Band;
    face: Point;
    scale: number;
    from: number;
    to: number;
    easeInSec: number;
    easeOutSec: number;
    /** Where the face is at a second, so that the close picture goes with it. */
    faceAt?: (sec: number) => Point;
    /** So far above the face its cap and hair reach, in shares of the source. They stay in the picture. */
    aboveFace?: number;
}): EditOp {
    const { canvas, source } = band;
    const closeAt = (sec: number): Box => {
        const point = faceAt(sec);
        const near = nearer(source, point, scale);
        const top = point.y - aboveFace;
        return near.y > top ? { ...near, y: round(Math.max(source.y, top)) } : near;
    };
    const at = { x: round(canvas.x + canvas.width / 2), y: round(canvas.y + canvas.height / 2), width: canvas.width };
    const move = (startSec: number, seconds: number, back: boolean): LayerKey[] => {
        const steps = Math.max(2, Math.ceil(seconds * KEYS_PER_SEC));
        return Array.from({ length: steps + 1 }, (_, step) => {
            const t = clamp(step / steps, 0, 1);
            const eased = t * t * (3 - 2 * t);
            const sec = startSec + t * seconds;
            return {
                atUs: Math.round(sec * 1e6),
                ...at,
                crop: between(source, closeAt(sec), back ? 1 - eased : eased),
            };
        });
    };
    const between2 = Math.max(0, Math.floor((to - easeOutSec - from - easeInSec) * HOLD_KEYS_PER_SEC));
    const held = Array.from({ length: between2 }, (_, index): LayerKey => {
        const sec = from + easeInSec + (index + 1) / HOLD_KEYS_PER_SEC;
        return { atUs: Math.round(sec * 1e6), ...at, crop: closeAt(sec) };
    });
    const track = [...move(from, easeInSec, false), ...held, ...move(to - easeOutSec, easeOutSec, true)].filter(
        (key, index, keys) => index === 0 || key.atUs > keys[index - 1].atUs
    );
    return {
        op: "layerAdd",
        kind: "video",
        source: "movie",
        name: "Closer to the face",
        startUs: Math.round(from * 1e6),
        endUs: Math.round(to * 1e6),
        ...at,
        crop: track[0].crop,
        track,
    };
}
