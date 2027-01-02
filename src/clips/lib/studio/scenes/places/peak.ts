import type { SKRSContext2D } from "@napi-rs/canvas";
import { chance } from "../../paint/motion";

/** A mountain with a lit and a dark side and a cap of snow whose lower edge is torn. */
export function peak(
    context: SKRSContext2D,
    x: number,
    foot: number,
    high: number,
    wide: number,
    { rock, snow }: { rock: readonly [string, string]; snow: readonly [string, string] },
    seed: number
): void {
    const top = { x, y: foot - high };
    const fold = x + wide * 0.08;
    const side = (color: string, to: number) => {
        context.beginPath();
        context.moveTo(top.x, top.y);
        context.lineTo(to, foot);
        context.lineTo(fold, foot);
        context.lineTo(x - wide * 0.03, foot - high * 0.52);
        context.closePath();
        context.fillStyle = color;
        context.fill();
    };
    side(rock[1], x - wide);
    side(rock[0], x + wide);
    const cap = 0.36 + 0.06 * chance(seed);

    for (const [color, way] of [
        [snow[1], -1],
        [snow[0], 1],
    ] as const) {
        context.beginPath();
        context.moveTo(top.x, top.y);
        context.lineTo(x + way * wide * cap, foot - high * (1 - cap));
        context.lineTo(x + way * wide * cap * 0.72, foot - high * (1 - cap * 0.78));
        context.lineTo(x + way * wide * cap * 0.52, foot - high * (1 - cap * 1.18));
        context.lineTo(x + way * wide * cap * 0.26, foot - high * (1 - cap * 0.86));
        context.lineTo(x - wide * 0.015, foot - high * (1 - cap * 1.12));
        context.closePath();
        context.fillStyle = color;
        context.fill();
    }
}
