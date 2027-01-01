import type { SKRSContext2D } from "@napi-rs/canvas";

/** Thin arms and legs, so that a drop or a stone can carry, push, wave and walk. */

export const ARMS = ["rest", "up", "hold", "push", "wave", "wide", "hang"] as const;
export type Arms = (typeof ARMS)[number];

interface Body {
    /** Where an arm grows out of the body, at each side. */
    shoulder: { x: number; y: number };
    /** Where the legs begin, and how long they are. */
    hip?: { x: number; y: number; long: number };
    /** The size of the whole figure: 1 is a body of about 200. */
    size: number;
    color: string;
    hand: string;
}

/** Hands against their shoulder: outwards and down. */
const HANDS: Record<Arms, readonly [number, number]> = {
    rest: [44, 52],
    up: [40, -86],
    hold: [6, -128],
    push: [96, -6],
    wave: [70, -70],
    wide: [92, -14],
    hang: [16, 78],
};

export function arms(
    context: SKRSContext2D,
    { shoulder, size, color, hand }: Body,
    { pose, at, side: facing = 1 }: { pose: Arms; at: number; side?: number }
): void {
    context.save();
    context.lineCap = "round";
    context.lineJoin = "round";

    for (const side of [-1, 1]) {
        // Only one hand waves, and a push goes to one side with both.
        const own: Arms = pose === "wave" && side !== facing ? "rest" : pose;
        const [out, down] = HANDS[own];
        const swing =
            own === "wave"
                ? 26 * Math.sin(at * 11)
                : own === "up"
                  ? 7 * Math.sin(at * 9 + side)
                  : 5 * Math.sin(at * 2.4 + side);
        const way = own === "push" ? facing : side;
        const from = { x: side * shoulder.x, y: shoulder.y };
        const to = {
            x: (own === "push" ? facing * shoulder.x : from.x) + way * (out + (own === "wave" ? swing : 0)) * size,
            y: from.y + (down + (own === "wave" ? 0 : swing)) * size,
        };
        // The elbow bends outwards.
        const elbow = {
            x: (from.x + to.x) / 2 + way * (own === "push" ? 0 : 20) * size,
            y: (from.y + to.y) / 2 + (own === "hold" || own === "up" ? 12 : 16) * size,
        };
        context.strokeStyle = color;
        context.lineWidth = 13 * size;
        context.beginPath();
        context.moveTo(from.x, from.y);
        context.quadraticCurveTo(elbow.x, elbow.y, to.x, to.y);
        context.stroke();
        context.beginPath();
        context.arc(to.x, to.y, 14 * size, 0, 7);
        context.fillStyle = hand;
        context.fill();
        context.lineWidth = 5 * size;
        context.stroke();
    }

    context.restore();
}

/** Two legs with shoes. `walk` is the way that was gone, so that the feet do not slide. */
export function legs(context: SKRSContext2D, { hip, size, color }: Body, walk: number, isWalking: boolean): void {
    if (!hip) {
        return;
    }

    context.save();
    context.lineCap = "round";
    context.strokeStyle = color;
    context.fillStyle = color;

    for (const side of [-1, 1]) {
        const step = isWalking ? Math.sin(walk / 34 + (side > 0 ? Math.PI : 0)) : 0;
        const lift = isWalking ? Math.max(0, Math.cos(walk / 34 + (side > 0 ? Math.PI : 0))) : 0;
        const foot = { x: side * hip.x + step * 26 * size, y: hip.y + (hip.long - lift * 16) * size };
        context.lineWidth = 13 * size;
        context.beginPath();
        context.moveTo(side * hip.x, hip.y);
        context.quadraticCurveTo(
            side * hip.x + (step + 0.4 * side) * 14 * size,
            hip.y + hip.long * 0.5 * size,
            foot.x,
            foot.y
        );
        context.stroke();
        context.beginPath();
        context.ellipse(foot.x + side * 6 * size, foot.y + 1, 19 * size, 10 * size, 0, 0, 7);
        context.fill();
    }

    context.restore();
}
