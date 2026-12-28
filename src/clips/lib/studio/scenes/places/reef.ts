import type { SKRSContext2D } from "@napi-rs/canvas";
import { blend } from "../../paint/colors";
import { chance } from "../../paint/motion";

/** What grows on the ground of the sea. */

/** Blades that sway in the water. */
export function plant(
    context: SKRSContext2D,
    {
        x,
        foot,
        high,
        color,
        at,
        seed,
    }: { x: number; foot: number; high: number; color: string; at: number; seed: number }
): void {
    context.beginPath();

    for (let blade = 0; blade < 4; blade++) {
        const root = x + (blade - 1.5) * 22;
        const tall = high * (0.6 + 0.4 * chance(seed + blade));
        const lean = 38 * Math.sin(at * 1.1 + seed + blade * 0.7);
        context.moveTo(root - 13, foot);
        context.bezierCurveTo(
            root - 24,
            foot - tall * 0.5,
            root + lean - 6,
            foot - tall * 0.6,
            root + lean * 1.5,
            foot - tall
        );
        context.bezierCurveTo(root + lean + 26, foot - tall * 0.55, root + 22, foot - tall * 0.4, root + 13, foot);
    }

    context.fillStyle = color;
    context.fill();
}

/** Corals of three kinds: a fan of branches, a ball and pipes. */
export function coral(
    context: SKRSContext2D,
    { x, foot, size, color, kind }: { x: number; foot: number; size: number; color: string; kind: number }
): void {
    const dark = blend(color, "#231a5c", 0.35);
    context.lineCap = "round";

    if (kind === 0) {
        for (const [shade, wide] of [
            [dark, 1],
            [color, 0.62],
        ] as const) {
            context.strokeStyle = shade;
            context.lineWidth = size * 0.17 * wide;
            context.beginPath();

            for (const [turn, long] of [
                [-0.85, 0.72],
                [-0.42, 1],
                [0.05, 1.12],
                [0.5, 0.94],
                [0.9, 0.66],
            ] as const) {
                const [tipX, tipY] = [x + Math.sin(turn) * long * size, foot - Math.cos(turn) * long * size];
                context.moveTo(x, foot);
                context.quadraticCurveTo(x + Math.sin(turn) * size * 0.2, foot - size * 0.45 * long, tipX, tipY);
                context.moveTo(x + (tipX - x) * 0.62, foot + (tipY - foot) * 0.66);
                context.lineTo(tipX + size * 0.2 * (turn < 0 ? 1 : -1), tipY + size * 0.05);
            }

            context.stroke();
        }
    } else if (kind === 1) {
        context.fillStyle = dark;
        context.beginPath();
        context.arc(x, foot, size * 0.62, Math.PI, 0);
        context.fill();
        context.fillStyle = color;
        context.beginPath();
        context.arc(x - size * 0.05, foot, size * 0.54, Math.PI, 0);
        context.fill();
        context.strokeStyle = dark;
        context.lineWidth = size * 0.045;
        context.beginPath();

        for (const turn of [-0.35, -0.12, 0.12, 0.34]) {
            context.moveTo(x + turn * size, foot);
            context.quadraticCurveTo(
                x + turn * size * 1.2,
                foot - size * 0.3,
                x + turn * size * 0.4,
                foot - size * 0.5
            );
        }

        context.stroke();
    } else {
        for (const [side, high] of [
            [-0.34, 0.62],
            [0, 1],
            [0.33, 0.76],
        ] as const) {
            context.fillStyle = color;
            context.beginPath();
            context.roundRect(
                x + side * size - size * 0.14,
                foot - high * size,
                size * 0.28,
                high * size + 8,
                size * 0.1
            );
            context.fill();
            context.fillStyle = dark;
            context.beginPath();
            context.ellipse(x + side * size, foot - high * size + size * 0.05, size * 0.14, size * 0.07, 0, 0, 7);
            context.fill();
        }
    }
}
