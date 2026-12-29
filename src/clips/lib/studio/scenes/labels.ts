import type { SKRSContext2D } from "@napi-rs/canvas";
import { CAPTION_BAND } from "../drawing";
import { spring } from "../paint/motion";
import { type } from "../paint/type";
import type { Box } from "./brush";
import { secondOf } from "./clock";
import type { SceneLabel } from "./data";
import type { Seen } from "./seen";
import type { Stage } from "./stage";
import { onScreen, type Size, type View } from "./view";

/** Words and numbers in the picture. Code finds their place: beside their actor, over no face and over no caption. */

export interface PlacedLabel {
    label: SceneLabel;
    from: number;
    until: number;
    size: number;
    wide: number;
    tall: number;
    /** From the point it belongs to, in the picture. */
    beside: { x: number; y: number };
}

/** What a viewer can read: apps lay their own signs over the edges. */
export const READABLE: Box = { left: 48, right: 1032, top: 150, bottom: CAPTION_BAND.from - 16 };
const SIZES = { plain: 84, big: 176 };
/** The mean width of a letter of the loud font against its size. Measured on Czech and English words. */
const LETTER = 0.6;
const GAP = 22;

const overlap = (a: Box, b: Box): number =>
    Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
    Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

export const boxAt = (x: number, y: number, { wide, tall }: Pick<PlacedLabel, "wide" | "tall">): Box => ({
    left: x - wide / 2,
    right: x + wide / 2,
    top: y - tall / 2,
    bottom: y + tall / 2,
});

const inside = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high));

/** Keeps a label in the part of the picture that can be read. */
export const readable = (x: number, y: number, { wide, tall }: Pick<PlacedLabel, "wide" | "tall">) => ({
    x: inside(x, READABLE.left + wide / 2, READABLE.right - wide / 2),
    y: inside(y, READABLE.top + tall / 2, READABLE.bottom - tall / 2),
});

/** A crowd is one body for its label. */
function togetherOf(
    all: readonly Seen[],
    middle: { x: number; y: number } | null
): Pick<Seen, "body" | "middle"> | null {
    const [first] = all;

    if (!first || !middle) {
        return null;
    }

    const body = all.reduce<Box>(
        (box, { body: own }) => ({
            left: Math.min(box.left, own.left),
            right: Math.max(box.right, own.right),
            top: Math.min(box.top, own.top),
            bottom: Math.max(box.bottom, own.bottom),
        }),
        first.body
    );
    return { body, middle };
}

interface Scene {
    stage: Stage;
    labels: readonly SceneLabel[];
    size: Size;
    viewAt(at: number): View;
}

function pointOf(stage: Stage, name: string, at: number, view: View, size: Size) {
    const point = stage.pointOf(name, at);
    return point ? onScreen(point, view, point.depth, size) : null;
}

/** The places of all labels, each one worked out at three moments of its time. The first in the list chooses first. */
export function placeLabels({ stage, labels, size: picture, viewAt }: Scene): PlacedLabel[] {
    const { clock } = stage;
    const placed: PlacedLabel[] = [];

    for (const label of labels) {
        const from = secondOf(label.at, clock);
        const until = label.until === null ? clock.seconds + 1 : secondOf(label.until, clock);
        const size = label.big ? SIZES.big : SIZES.plain;
        const plain = label.text.length * LETTER * size;
        const wide = Math.min(plain, 900);
        const shape = { size: (size * wide) / plain, wide, tall: ((size * wide) / plain) * 1.18 };
        const last = Math.min(until, clock.seconds);
        const moments = [from + 0.15, (from + last) / 2, last - 0.1].map((at) => {
            const view = viewAt(at);
            return {
                at,
                view,
                seen: stage.look(at, view, picture),
                anchor: pointOf(stage, label.on, at, view, picture),
            };
        });
        const own = togetherOf(moments[1]?.seen.filter(({ id }) => id === label.on) ?? [], moments[1]?.anchor ?? null);
        const half = own
            ? {
                  left: own.middle.x - own.body.left,
                  right: own.body.right - own.middle.x,
                  up: own.middle.y - own.body.top,
                  down: own.body.bottom - own.middle.y,
              }
            : { left: 40, right: 40, up: 40, down: 40 };
        const choices = [
            { x: 0, y: half.down + GAP + shape.tall / 2 },
            { x: 0, y: -half.up - GAP - shape.tall / 2 },
            { x: half.right + GAP + wide / 2, y: 0 },
            { x: -half.left - GAP - wide / 2, y: 0 },
            { x: 0, y: -half.up - 120 - shape.tall },
            { x: 0, y: half.down + 120 + shape.tall },
            { x: half.right + wide * 0.3, y: -half.up - shape.tall * 0.4 },
            { x: -half.left - wide * 0.3, y: -half.up - shape.tall * 0.4 },
        ];
        const cost = (choice: { x: number; y: number }, index: number): number =>
            moments.reduce((sum, { at, anchor, seen }) => {
                if (!anchor) {
                    return sum;
                }

                const spot = readable(anchor.x + choice.x, anchor.y + choice.y, shape);
                const box = boxAt(spot.x, spot.y, shape);
                const away = Math.hypot(spot.x - anchor.x - choice.x, spot.y - anchor.y - choice.y);
                const faces = seen.reduce(
                    (all, { face, body, id }) =>
                        all + (face ? overlap(box, face) * 6 : 0) + overlap(box, body) * (id === label.on ? 0.5 : 0.8),
                    0
                );
                const others = placed
                    .filter((other) => other.from < at + 0.2 && other.until > at - 0.2)
                    .reduce((all, other) => {
                        const there = pointOf(stage, other.label.on, at, viewAt(at), picture);
                        const place = there && readable(there.x + other.beside.x, there.y + other.beside.y, other);
                        return all + (place ? overlap(box, boxAt(place.x, place.y, other)) * 9 : 0);
                    }, 0);
                return sum + faces + others + away * 60 + index * 260;
            }, 0);
        const best = choices
            .map((choice, index) => ({ choice, cost: cost(choice, index) }))
            .sort((a, b) => a.cost - b.cost)[0];
        placed.push({ label, from, until, ...shape, beside: best?.choice ?? { x: 0, y: 0 } });
    }

    return placed;
}

/** Where a label is in the picture at a moment, or null while it is not there. */
export function labelBox(placed: PlacedLabel, stage: Stage, at: number, view: View, size: Size): Box | null {
    if (at < placed.from || at > placed.until) {
        return null;
    }

    const anchor = pointOf(stage, placed.label.on, at, view, size);

    if (!anchor) {
        return null;
    }

    const { x, y } = readable(anchor.x + placed.beside.x, anchor.y + placed.beside.y, placed);
    return boxAt(x, y, placed);
}

export function paintLabels(
    context: SKRSContext2D,
    all: readonly PlacedLabel[],
    {
        stage,
        at,
        view,
        size,
        colors,
    }: { stage: Stage; at: number; view: View; size: Size; colors: { accent: string; ink: string } }
): void {
    for (const placed of all) {
        const box = labelBox(placed, stage, at, view, size);

        if (!box) {
            continue;
        }

        const { label } = placed;
        const enter = spring(at - placed.from + 0.03, { hz: 2.4, damp: 0.42 });
        const leave = Math.min(1, (placed.until - at) / 0.16);
        context.save();
        context.translate((box.left + box.right) / 2, (box.top + box.bottom) / 2);
        context.scale(enter * leave, enter * leave);
        context.rotate(label.big ? -0.035 : 0);
        type(context, label.text, {
            x: 0,
            y: 0,
            size: placed.size,
            maxWidth: placed.wide * 1.06,
            color: label.big ? colors.accent : "#ffffff",
            edge: { color: colors.ink, width: placed.size * 0.13 },
            depth: label.big ? 14 : 0,
            depthColor: colors.ink,
        });
        context.restore();
    }
}
