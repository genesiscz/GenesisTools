import { SafeJSON } from "@genesiscz/utils/json";
import { TEXT_SIZE_MAX } from "@genesiscz/utils/recording-editor/behind";
import { twoInPicture } from "./caption-text";
import type { Box, FactsFile } from "./facts";
import { factsOf } from "./facts";
import { type LayoutSpan, layoutAt, middleOf, partsOf } from "./layout";
import { steadyMatte } from "./matte";
import { median } from "./motion";
import {
    downFrom,
    downThenUp,
    type Looks,
    overlap,
    type Place,
    type Span,
    type TextOp,
    type TextRoom,
    type TextShape,
    textBox,
} from "./place-text";
import type { ClipContext } from "./proposals";
import { SAFE_CENTRE_X } from "./safe-zone";
import { isPerson } from "./scenes/layouts";

/** Where the captions stand, which is a choice of its own beside their style. */

export const FOLLOWS = [
    { id: "still", title: "Stays in place", about: "One height for the whole scene, clear of the face." },
    { id: "seam", title: "On the seam", about: "On the line between the camera and the game." },
    { id: "face", title: "Follows the face", about: "Under the chin, and it glides along when he moves." },
    { id: "speaker", title: "Beside who speaks", about: "Next to the one of two people whose mouth moves." },
    { id: "behind", title: "Behind the head", about: "He stands in front of the words." },
    { id: "free", title: "In the free room", about: "Where the least happens in the picture." },
] as const;
export type FollowId = (typeof FOLLOWS)[number]["id"];

/** One card before it has a place. */
export interface UnplacedCard {
    op: Omit<TextOp, "x" | "y">;
    fromSec: number;
    toSec: number;
    /** 0 is the one on the left. */
    speaker?: number;
}

export type PlacedText = Pick<TextOp, "x" | "y" | "track" | "behind" | "size" | "block">;

export interface FollowInput {
    facts: FactsFile;
    context: ClipContext;
    room: TextRoom;
    looks: Looks;
    /** The height that this streamer's captions usually have, or that the layout asks for. */
    wantedY(atSec: number): number;
    /** One place for as long as the layout stays; only a face that stays under the words moves them. */
    steady: boolean;
}

/** A face under the words for so long moves all the cards of that time to one other place. */
const LONG_COVER_SEC = 2.5;

const round = (value: number) => Math.round(value * 10_000) / 10_000;
const shapeOf = ({ op }: UnplacedCard): TextShape => op;
/** A smaller text beside the face is better than none. */
const SMALLER = [1, 0.8, 0.65, 0.5];

/** A card in the free place nearest to what was wanted, smaller when it has to be. */
function fitted(card: UnplacedCard, places: readonly Place[], { room }: FollowInput): PlacedText | null {
    // A smaller card beside a board of the game is better than a large one on it, and any card is better than none.
    for (const strict of [true, false]) {
        for (const share of SMALLER) {
            const size = round((card.op.size ?? 0.055) * share);
            const place = room.place({ ...shapeOf(card), size }, places, card, strict);

            if (place) {
                return { ...place, size };
            }
        }
    }

    return null;
}

/** Words on the free background fill this much of its width, and they are this much larger or smaller for it. */
const FILLED = 0.98;
const LARGER = Array.from({ length: 27 }, (_, step) => 1.8 - step * 0.05);
/** The size of a scene is the one at which so many of its cards fit. The others get smaller alone. */
const MOST_CARDS = 0.75;
/** A second line is this much of the size of the letters, in heights of the picture, and a third one is too much. */
const LINE = 0.72;

/**
 * Below a picture that leaves room there: in the middle of that room, and as large as it allows, with one size for the
 * whole scene. A loud card stays larger than a quiet one.
 */
function inZone(scene: readonly UnplacedCard[], { room, context, looks }: FollowInput): PlacedText[] | null {
    const zones = scene.map((card) => room.zone("below", card));
    const [zone] = zones;

    if (!zone || zones.some((other) => other === undefined)) {
        return null;
    }

    const middle = middleOf(zone);
    const at = (card: UnplacedCard, larger: number): PlacedText & { fits: boolean } => {
        const size = Math.min(TEXT_SIZE_MAX, round((card.op.size ?? 0.055) * larger));
        const block = { ...card.op.block, width: round(zone.width * FILLED) };
        const boxOf = (text: string) =>
            textBox({ ...shapeOf(card), text, size, block }, { x: 0.5, y: 0.5 }, context.canvas, looks);
        const box = boxOf(card.op.text);
        const most = Math.min(zone.height, boxOf("A").height + LINE * size);
        return { ...middle, size, block, fits: box.width <= zone.width && box.height <= most };
    };
    const larger = LARGER.find(
        (factor) => scene.filter((card) => at(card, factor).fits).length >= MOST_CARDS * scene.length
    );
    const placed = scene.map((card) =>
        LARGER.filter((factor) => factor <= (larger ?? 1))
            .map((factor) => at(card, factor))
            .find(({ fits }) => fits)
    );
    return placed.every((place) => place !== undefined) ? placed.map(({ fits: _fits, ...place }) => place) : null;
}

/** A place nearer to the wanted one is good enough when this share of the cards can stand there. */
const ENOUGH = 0.85;

/** Two stretches of one layout are one scene: the words do not move where the picture does not change. */
const shapeOfLayout = (span: LayoutSpan | undefined) =>
    span ? SafeJSON.stringify({ ...span, fromSec: 0, toSec: 0, path: undefined, paused: undefined }) : "";

function scenesOf(cards: readonly UnplacedCard[], { context, steady }: FollowInput): UnplacedCard[][] {
    const groups = Map.groupBy(cards, (card) => {
        const span = layoutAt(context.layout, card.fromSec);
        return steady ? shapeOfLayout(span) : span;
    });
    return [...groups.values()];
}

/** The places that never stand on a title or another text while a card of the scene is shown; all when none does. */
function offTexts(scene: readonly UnplacedCard[], places: readonly Place[], input: FollowInput): readonly Place[] {
    const { standing = [], canvas } = input.context;
    const free = places.filter((place) =>
        scene.every((card) => {
            const box = textBox(shapeOf(card), place, canvas, input.looks);
            return standing.every(
                (text) => text.toSec <= card.fromSec || text.fromSec >= card.toSec || !overlap(text.box, box)
            );
        })
    );
    return free.length > 0 ? free : places;
}

function coversFace(card: UnplacedCard, place: Place, { room, context, looks }: FollowInput): boolean {
    const box = textBox(shapeOf(card), place, context.canvas, looks);
    return room.heads.some((head) => head.atSec >= card.fromSec && head.atSec <= card.toSec && overlap(head.box, box));
}

function onAText(card: UnplacedCard, place: Place, { context, looks }: FollowInput): boolean {
    const box = textBox(shapeOf(card), place, context.canvas, looks);
    return (context.standing ?? []).some(
        (text) => text.fromSec < card.toSec && card.fromSec < text.toSec && overlap(text.box, box)
    );
}

/**
 * The cards stay at the common place. One that would stand on another text moves. Where the place is not free for a
 * long time, over two cards or more (a face is under it), that whole stretch stands at one other place; one card alone
 * stays. A card for which the picture has no room at all is left out.
 */
function stayingPut(
    scene: readonly UnplacedCard[],
    common: Place,
    places: readonly Place[],
    input: FollowInput
): Array<PlacedText | null> {
    const isFree = (card: UnplacedCard, place: Place) => input.room.free(shapeOf(card), place, card);
    const near = downThenUp(common);
    const placed = scene.map((card): PlacedText | null => input.room.put(shapeOf(card), common));
    let run: number[] = [];
    const move = () => {
        const long = run.length > 1 && scene[run[run.length - 1]].toSec - scene[run[0]].fromSec >= LONG_COVER_SEC;

        const freeAt = (place: Place) => run.filter((index) => isFree(scene[index], place)).length;
        const [best] = long ? [...places].sort((a, b) => freeAt(b) - freeAt(a)) : [];

        for (const index of run) {
            const card = scene[index];

            if (best && isFree(card, best)) {
                placed[index] = input.room.put(shapeOf(card), best);
            } else if (long || !fitted(card, near, input)) {
                placed[index] = fitted(card, near, input);
            }
        }

        run = [];
    };

    for (const [index, card] of scene.entries()) {
        if (onAText(card, common, input)) {
            // A title is under it: the nearest place for this one card.
            move();
            placed[index] = fitted(card, near, input);
        } else if (!isFree(card, common) && coversFace(card, common, input)) {
            run.push(index);
        } else {
            // Whatever else is under it (a board of the game) does not move it.
            move();
        }
    }

    move();
    return placed;
}

/** One height for a whole scene, so the captions do not jump; where a face comes down to it, a card gets its own. */
function still(cards: readonly UnplacedCard[], input: FollowInput): Array<PlacedText | null> {
    const scenes = scenesOf(cards, input);
    const placed = new Map<UnplacedCard, PlacedText | null>();

    for (const scene of scenes) {
        const outside = inZone(scene, input);

        if (outside) {
            for (const [index, card] of scene.entries()) {
                placed.set(card, outside[index]);
            }

            continue;
        }

        const all = downThenUp({ x: 0.5, y: input.wantedY(scene[0].fromSec) });
        const places = input.steady ? offTexts(scene, all, input) : all;
        const isFree = (card: UnplacedCard, place: Place) => input.room.free(shapeOf(card), place, card);
        // The place where most cards can stand. In a scene where the head goes everywhere no place is free for all.
        let common = places[0];
        let most = 0;

        const lower = input.steady ? offTexts(scene, downFrom(places[0]), input) : downFrom(places[0]);

        for (const place of [...lower, ...places]) {
            if (most >= ENOUGH * scene.length) {
                break;
            }

            const count = scene.filter((card) => isFree(card, place)).length;

            if (count > most) {
                [common, most] = [place, count];
            }
        }

        if (input.steady) {
            const held = stayingPut(scene, common, places, input);

            for (const [index, card] of scene.entries()) {
                placed.set(card, held[index]);
            }

            continue;
        }

        const near = downThenUp(common);

        for (const card of scene) {
            placed.set(card, isFree(card, common) ? common : fitted(card, near, input));
        }
    }

    return cards.map((card) => placed.get(card) ?? null);
}

/** The line where the camera's row and another row of the layout touch, and whether the camera is the upper one. */
function seamOf(span: LayoutSpan | undefined): { y: number; cameraAbove: boolean } | null {
    const rows = partsOf(span)
        .filter(({ canvas, role }) => !role && canvas.width > 0.95)
        .sort((a, b) => a.canvas.y - b.canvas.y);
    const seams = rows.slice(1).flatMap((lower, index) => {
        const upper = rows[index];
        const cameraAbove = upper.part.startsWith("camera");
        const touch = Math.abs(upper.canvas.y + upper.canvas.height - lower.canvas.y) < 0.01;
        return touch && (cameraAbove || lower.part.startsWith("camera")) ? [{ y: lower.canvas.y, cameraAbove }] : [];
    });
    return seams[0] ?? null;
}

/** Half on the camera and half on the game: nothing of either is lost, and the eye finds it at once. */
function seam(cards: readonly UnplacedCard[], input: FollowInput): Array<PlacedText | null> {
    const rest = still(cards, input);
    return cards.map((card, index) => {
        const line = seamOf(layoutAt(input.context.layout, card.fromSec));

        if (!line) {
            return rest[index];
        }

        const near = [0, 0.02, -0.02, 0.04, 0.06].map((step) => ({
            x: 0.5,
            y: line.y + (line.cameraAbove ? step : -step),
        }));
        return fitted(card, near.concat(near.map(({ y }) => ({ x: SAFE_CENTRE_X, y }))), input) ?? rest[index];
    });
}

/** The head has to leave this much of the picture before the words go after it, so that they never tremble. */
const DEAD = { x: 0.05, y: 0.035 };
/** How long it has to stay outside, and how long the way takes. */
const PATIENCE_SEC = 0.3;
const GLIDE_SEC = 0.45;
/** A change this large is a cut of the camera, and the words go with it at once. */
const JUMP = 0.25;

export interface PathKey extends Place {
    atSec: number;
}

/**
 * The way of a point that follows the head: it holds, and glides only when the head has left a zone around it. Planned
 * for the whole clip before anything is drawn.
 */
export function calmPath(points: readonly PathKey[]): PathKey[] {
    const smooth = points.map((point, index) => {
        const near = points
            .slice(Math.max(0, index - 2), index + 3)
            .filter((other) => Math.abs(other.x - point.x) < JUMP);
        return { atSec: point.atSec, x: median(near.map((other) => other.x)), y: median(near.map((other) => other.y)) };
    });
    const [first] = smooth;

    if (!first) {
        return [];
    }

    const keys: PathKey[] = [first];
    let held = first;
    let outside: number | null = null;

    for (const [index, point] of smooth.entries()) {
        const [x, y] = [Math.abs(point.x - held.x), Math.abs(point.y - held.y)];

        if (Math.max(x, y) >= JUMP) {
            const cutSec = point.atSec - 0.001;
            let from: PathKey = { ...held, atSec: cutSec };

            // A glide that still runs ends at the cut, where it has got to, so that the keys stay in the order of time.
            if (held.atSec > cutSec) {
                from = { ...pathAt(keys.slice(-2), cutSec), atSec: cutSec };
                keys.pop();
            }

            keys.push(from, point);
            held = point;
            outside = null;
            continue;
        }

        if (x <= DEAD.x && y <= DEAD.y) {
            outside = null;
            continue;
        }

        outside ??= point.atSec;

        if (point.atSec - outside < PATIENCE_SEC || point.atSec < held.atSec) {
            continue;
        }

        const ahead = smooth.slice(index).filter((other) => other.atSec <= point.atSec + 0.8);
        const target = { x: median(ahead.map((other) => other.x)), y: median(ahead.map((other) => other.y)) };
        keys.push({ ...held, atSec: point.atSec }, { ...target, atSec: point.atSec + GLIDE_SEC });
        held = { ...target, atSec: point.atSec + GLIDE_SEC };
        outside = null;
    }

    return keys;
}

/** Where the path is at a time: evenly from key to key, and the ends hold. */
export function pathAt(keys: readonly PathKey[], atSec: number): Place {
    const next = keys.findIndex((key) => key.atSec > atSec);

    if (next <= 0) {
        const { x, y } = keys.at(next === 0 ? 0 : -1) ?? { x: 0.5, y: 0.5 };
        return { x, y };
    }

    const [a, b] = [keys[next - 1], keys[next]];
    const share = (atSec - a.atSec) / Math.max(0.001, b.atSec - a.atSec);
    return { x: a.x + (b.x - a.x) * share, y: a.y + (b.y - a.y) * share };
}

/** The keys of a card along a path, or the one place where it stands. */
function along(keys: readonly PathKey[], { fromSec, toSec }: Span, placeOf: (at: Place) => Place): PlacedText {
    const times = [fromSec, ...keys.map((key) => key.atSec).filter((at) => at > fromSec && at < toSec), toSec];
    const track = times.map((at) => {
        const place = placeOf(pathAt(keys, at));
        return { at: Math.round(at * 1000) / 1000, x: round(place.x), y: round(place.y) };
    });
    const [first] = track;
    const moves = track.some((key) => Math.abs(key.x - first.x) > 0.002 || Math.abs(key.y - first.y) > 0.002);
    return { x: first.x, y: first.y, ...(moves ? { track } : {}) };
}

/** A head this far from where it was a moment ago belongs to somebody else. */
const ELSEWHERE = 0.2;

/** The people of one reading, from the left of the source. */
const fromLeft = (heads: TextRoom["heads"]): Box[] =>
    [...heads].sort((a, b) => a.across - b.across).map(({ box }) => box);

/** The head of one person in each reading: of the one on the given side, else of whoever is the largest at first. */
function onePerson(heads: TextRoom["heads"], side: number | undefined): Array<{ atSec: number; box: Box }> {
    const readings = [...Map.groupBy(heads, (head) => head.atSec)]
        .map(([atSec, all]) => ({ atSec, boxes: fromLeft(all) }))
        .sort((a, b) => a.atSec - b.atSec);
    const path: Array<{ atSec: number; box: Box }> = [];

    for (const { atSec, boxes } of readings) {
        const before = path.at(-1)?.box;
        const away = (box: Box) => (before ? Math.abs(middleOf(box).x - middleOf(before).x) : 0);
        const [largest] = [...boxes].sort((a, b) => b.width * b.height - a.width * a.height);
        const [nearest] = [...boxes].sort((a, b) => away(a) - away(b));

        if (boxes.length > 1) {
            path.push({
                atSec,
                box: side === undefined ? (before ? nearest : largest) : boxes[side === 0 ? 0 : boxes.length - 1],
            });
        } else if (side === undefined || away(largest) < ELSEWHERE) {
            path.push({ atSec, box: largest });
        }
    }

    return path;
}

/** The side of the one who says the most, when two people were told apart. */
export function mainSide(cards: ReadonlyArray<{ speaker?: number; letters: number }>): number | undefined {
    const letters = [0, 1].map((side) =>
        cards.reduce((sum, card) => sum + (card.speaker === side ? card.letters : 0), 0)
    );
    return letters[0] + letters[1] === 0 ? undefined : letters[1] > letters[0] ? 1 : 0;
}

/** The scan boxes the face from the brows to the chin; a beard and the neck go on below. */
const UNDER_CHIN = 0.2;
const OVER_HAIR = 0.75;
/** The words hold still while the head sways a little, so they may have to stand this much farther away from it. */
const FARTHER = [0, 0.02, 0.04, 0.06];
/** Lower is better than beside: so far down a place under the head is tried first. */
const LOWER = Array.from({ length: 8 }, (_, step) => step * 0.02);

/** Under the chin where there is room, else over the hair. It never covers the face, because it goes where the face goes. */
function face(cards: readonly UnplacedCard[], input: FollowInput): Array<PlacedText | null> {
    const { room, looks, context } = input;
    const rest = still(cards, input);
    const said = cards.map(({ speaker, op }) => ({ speaker, letters: op.text.length }));
    const person = onePerson(room.heads, mainSide(said));
    const sides = [
        {
            keys: calmPath(
                person.map(({ atSec, box }) => ({
                    atSec,
                    x: middleOf(box).x,
                    y: box.y + box.height * (1 + UNDER_CHIN),
                }))
            ),
            below: true,
        },
        {
            keys: calmPath(
                person.map(({ atSec, box }) => ({
                    atSec,
                    x: middleOf(box).x,
                    y: box.y - box.height * OVER_HAIR,
                }))
            ),
            below: false,
        },
    ];

    if (sides[0].keys.length === 0) {
        return rest;
    }

    const at = (card: UnplacedCard, { keys, below }: (typeof sides)[number], farther: number): PlacedText | null => {
        const box = textBox(shapeOf(card), { x: 0.5, y: 0.5 }, context.canvas, looks);
        const reach = below ? 0.5 - box.y + farther : 0.5 - (box.y + box.height) - farther;
        const placed = along(keys, card, (point) => room.put(shapeOf(card), { x: point.x, y: point.y + reach }));
        const stops = placed.track ?? [{ at: card.fromSec, x: placed.x ?? 0.5, y: placed.y ?? 0.5 }];
        const clear = stops.every((stop, step) =>
            room.free(
                shapeOf(card),
                stop,
                { fromSec: stop.at, toSec: stops[step + 1]?.at ?? card.toSec },
                room.zones.at(-1)
            )
        );
        return clear ? placed : null;
    };
    const ways = sides.flatMap((side) => FARTHER.map((farther) => cards.map((card) => at(card, side, farther))));
    // One distance for all cards, so that only the head moves them. Where it covers a face, a card takes its own.
    const counts = ways.map((way) => way.filter(Boolean).length);
    const best = ways[counts.indexOf(Math.max(...counts))];
    return cards.map((card, index) => {
        const own = best[index] ?? ways.find((way) => way[index])?.[index];

        if (own) {
            return own;
        }

        // It stands still as near to the head as it can, so that the words do not jump across the picture.
        const box = textBox(shapeOf(card), { x: 0.5, y: 0.5 }, context.canvas, looks);
        const chin = pathAt(sides[0].keys, (card.fromSec + card.toSec) / 2);
        const near = room.put(shapeOf(card), { x: chin.x, y: chin.y + 0.5 - box.y });
        const lower = LOWER.map((step) => ({ x: near.x, y: near.y + step }));
        return fitted(card, [...lower, ...downThenUp(near)], input) ?? rest[index];
    });
}

/** Under the one who speaks, on his side of the picture. */
function speaker(cards: readonly UnplacedCard[], input: FollowInput): Array<PlacedText | null> {
    const followed = face(cards, input);
    return cards.map((card, index) => {
        if (card.speaker === undefined) {
            return followed[index];
        }

        const during = input.room.heads.filter(
            (head) => head.atSec >= card.fromSec - 0.3 && head.atSec <= card.toSec + 0.3
        );
        const people = [...Map.groupBy(during, (head) => head.atSec).values()]
            .filter((all) => all.length > 1)
            .map(fromLeft);
        const own = people.map((all) => all[Math.min(all.length - 1, card.speaker ?? 0)]);

        if (own.length === 0) {
            return followed[index];
        }

        const x = median(own.map((box) => middleOf(box).x));
        const chin = median(own.map((box) => box.y + box.height * (1 + UNDER_CHIN)));
        const box = textBox(shapeOf(card), { x: 0.5, y: 0.5 }, input.context.canvas, input.looks);
        const wanted = input.room.put(shapeOf(card), { x, y: chin + 0.5 - box.y });
        return fitted(card, downThenUp(wanted), input) ?? followed[index];
    });
}

/** How much of the words shows above the head: less, and nobody could read them. */
const BEHIND_LARGER = 1.5;

/** Large and at the height of the hair, where the cut-out of the person holds still. Elsewhere the card stays in front. */
function behind(cards: readonly UnplacedCard[], input: FollowInput): Array<PlacedText | null> {
    const rest = still(cards, input);
    return cards.map((card, index) => {
        const matte = steadyMatte(input.facts, card.fromSec, card.toSec);
        const tops = (matte?.tops ?? []).filter(
            (top) => top.atSec >= card.fromSec - 0.3 && top.atSec <= card.toSec + 0.3
        );
        const head = input.room.heads.filter(
            (item) => item.atSec >= card.fromSec - 0.3 && item.atSec <= card.toSec + 0.3
        );

        // With two people one above the other there is no one head to stand behind.
        const isTwo =
            partsOf(layoutAt(input.context.layout, card.fromSec)).filter(({ part }) => isPerson(part)).length > 1;

        if (tops.length === 0 || head.length === 0 || isTwo) {
            return rest[index];
        }

        const size = round((card.op.size ?? 0.055) * BEHIND_LARGER);
        const hair = median(head.map(({ box }) => box.y - box.height * 0.45));
        const box = textBox({ ...shapeOf(card), size }, { x: 0.5, y: 0.5 }, input.context.canvas, input.looks);
        // Two thirds of the letters stand clear above the hair.
        const y = hair - box.height * 0.17;
        const camera = partsOf(layoutAt(input.context.layout, card.fromSec)).findLast(({ part }) => part === "camera");
        const top = camera?.canvas.y ?? 0;
        return y - box.height / 2 > top + 0.02 ? { x: 0.5, y: round(y), size, behind: "person" } : rest[index];
    });
}

/** Rows and columns in which a free place is looked for. */
const LOOK_AT = {
    across: [0.5, SAFE_CENTRE_X, 0.38, 0.62],
    down: Array.from({ length: 16 }, (_, row) => 0.16 + row * 0.045),
};

/** One place for the whole scene, where the picture is calm and nobody's face, text or overlay stands. */
function free(cards: readonly UnplacedCard[], input: FollowInput): Array<PlacedText | null> {
    const { room, context, looks } = input;
    const rest = still(cards, input);
    const scenes = Map.groupBy(cards, (card) => layoutAt(context.layout, card.fromSec));
    const placed = new Map<UnplacedCard, PlacedText>();

    for (const scene of scenes.values()) {
        const during = { fromSec: scene[0].fromSec, toSec: scene.at(-1)?.toSec ?? scene[0].toSec };
        const widest = scene.reduce((a, b) => (a.op.text.length >= b.op.text.length ? a : b));
        const options = LOOK_AT.down.flatMap((y) =>
            LOOK_AT.across.flatMap((x) => {
                const held = scene.filter((card) => room.free(shapeOf(card), { x, y }, card)).length / scene.length;
                const back = room.behind(textBox(shapeOf(widest), { x, y }, context.canvas, looks), during);
                const calm = back ? 1 - Math.min(1, back.rough / 40) : 0.5;
                return held < 0.7
                    ? []
                    : [{ x, y, worth: held * 2 + calm - Math.abs(y - 0.6) * 0.3 - Math.abs(x - 0.5) * 0.2 }];
            })
        );
        const best = options.sort((a, b) => b.worth - a.worth)[0];

        if (best) {
            for (const card of scene) {
                if (room.free(shapeOf(card), best, card)) {
                    placed.set(card, { x: best.x, y: round(best.y) });
                }
            }
        }
    }

    return cards.map((card, index) => placed.get(card) ?? rest[index]);
}

const WAYS: Record<FollowId, typeof still> = { still, seam, face, speaker, behind, free };

/** A place for each card, or null for one that finds no room at all. */
export const placeCards = (follow: FollowId, cards: readonly UnplacedCard[], input: FollowInput) =>
    WAYS[follow](cards, input);

/** Why this clip cannot have it, in words for a person, or null. */
export function followBlocked(
    follow: FollowId,
    facts: FactsFile,
    context: Pick<ClipContext, "layout" | "source" | "canvas">
): string | null {
    const heads = factsOf(facts, "head").length;

    switch (follow) {
        case "still":
        case "free":
            return null;
        case "seam":
            return context.layout.some((span) => seamOf(span) !== null)
                ? null
                : "This clip shows one picture, so there is no line between two.";
        case "face":
            return heads > 0 ? null : "No face was found in this clip.";
        case "speaker":
            return twoInPicture(facts, context).length > 0 ? null : "This clip shows no two people together.";
        case "behind":
            return factsOf(facts, "matte").length > 0 ? null : "The person was not cut out in this clip.";
    }
}

export const isFollow = (value: string): value is FollowId => FOLLOWS.some((follow) => follow.id === value);
