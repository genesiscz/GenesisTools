import type { SKRSContext2D } from "@napi-rs/canvas";
import { blend } from "../paint/colors";
import { chance } from "../paint/motion";
import { circles } from "./brush";

/** Small things that fill a land. Each one is a few flat shapes, because dozens of them are seen at once. */

/** A fir of three steps, lit from the right. */
export function fir(
    context: SKRSContext2D,
    x: number,
    foot: number,
    high: number,
    [dark, light]: readonly [string, string]
): void {
    const wide = high * 0.27;
    context.fillStyle = blend(dark, "#3a2418", 0.6);
    context.fillRect(x - high * 0.03, foot - high * 0.16, high * 0.06, high * 0.16);

    for (const [color, share] of [
        [dark, 0],
        [light, 1],
    ] as const) {
        context.beginPath();

        for (const [top, bottom, reach] of [
            [1, 0.62, 0.62],
            [0.8, 0.36, 0.82],
            [0.58, 0.1, 1],
        ] as const) {
            context.moveTo(x, foot - high * top);
            context.lineTo(x + wide * reach, foot - high * bottom);
            context.lineTo(share === 0 ? x - wide * reach : x + wide * reach * 0.18, foot - high * bottom);
            context.closePath();
        }

        context.fillStyle = color;
        context.fill();
    }
}

/** A round leafy tree, three balls and their light. */
export function leafy(
    context: SKRSContext2D,
    x: number,
    foot: number,
    high: number,
    [dark, light]: readonly [string, string]
): void {
    const size = high * 0.3;
    context.fillStyle = blend(dark, "#3a2418", 0.6);
    context.fillRect(x - high * 0.035, foot - high * 0.4, high * 0.07, high * 0.4);
    const balls = [
        [x - size * 0.6, foot - high * 0.5, size * 0.78],
        [x + size * 0.62, foot - high * 0.52, size * 0.76],
        [x, foot - high * 0.72, size],
    ] as const;
    circles(context, balls);
    context.fillStyle = dark;
    context.fill();
    circles(
        context,
        balls.map(([ballX, ballY, radius]) => [ballX + radius * 0.14, ballY - radius * 0.2, radius * 0.72] as const)
    );
    context.fillStyle = light;
    context.fill();
}

export function bush(
    context: SKRSContext2D,
    x: number,
    foot: number,
    size: number,
    [dark, light]: readonly [string, string]
): void {
    circles(context, [
        [x - size * 0.6, foot - size * 0.32, size * 0.42],
        [x + size * 0.6, foot - size * 0.3, size * 0.4],
        [x, foot - size * 0.5, size * 0.56],
    ]);
    context.fillStyle = dark;
    context.fill();
    circles(context, [
        [x + size * 0.1, foot - size * 0.62, size * 0.38],
        [x - size * 0.52, foot - size * 0.42, size * 0.26],
    ]);
    context.fillStyle = light;
    context.fill();
}

/** Tufts of grass on a line. */
export function grass(context: SKRSContext2D, x: number, foot: number, size: number, sway: number): void {
    for (const [side, long] of [
        [-0.5, 0.7],
        [0, 1],
        [0.5, 0.75],
    ] as const) {
        context.moveTo(x + side * size * 0.5 - size * 0.12, foot + 4);
        context.quadraticCurveTo(
            x + side * size * 0.6,
            foot - size * long * 0.6,
            x + side * size + sway * size,
            foot - size * long
        );
        context.quadraticCurveTo(
            x + side * size * 0.7 + size * 0.1,
            foot - size * long * 0.5,
            x + side * size * 0.5 + size * 0.12,
            foot + 4
        );
    }
}

export function flower(context: SKRSContext2D, x: number, foot: number, size: number, color: string): void {
    context.strokeStyle = "#2f8f4e";
    context.lineWidth = size * 0.14;
    context.beginPath();
    context.moveTo(x, foot);
    context.lineTo(x, foot - size * 1.5);
    context.stroke();
    circles(
        context,
        Array.from({ length: 5 }, (_, leaf) => {
            const turn = (leaf / 5) * 2 * Math.PI;
            return [
                x + Math.cos(turn) * size * 0.36,
                foot - size * 1.5 + Math.sin(turn) * size * 0.36,
                size * 0.27,
            ] as const;
        })
    );
    context.fillStyle = color;
    context.fill();
    circles(context, [[x, foot - size * 1.5, size * 0.2]]);
    context.fillStyle = "#ffe07a";
    context.fill();
}

/** A far house of a village: a box, a roof and one window. */
export function hut(
    context: SKRSContext2D,
    x: number,
    foot: number,
    size: number,
    colors: { wall: string; roof: string; window: string }
): void {
    context.fillStyle = colors.wall;
    context.fillRect(x - size * 0.5, foot - size * 0.62, size, size * 0.66);
    context.fillStyle = colors.roof;
    context.beginPath();
    context.moveTo(x - size * 0.66, foot - size * 0.58);
    context.lineTo(x, foot - size * 1.16);
    context.lineTo(x + size * 0.66, foot - size * 0.58);
    context.closePath();
    context.fill();
    context.fillStyle = colors.window;
    context.fillRect(x - size * 0.15, foot - size * 0.44, size * 0.3, size * 0.26);
}

/** A small flock that beats its wings. */
export function birds(context: SKRSContext2D, x: number, y: number, at: number, color: string, count = 5): void {
    context.strokeStyle = color;
    context.lineWidth = 6;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.beginPath();

    for (let bird = 0; bird < count; bird++) {
        const [bx, by] = [x - Math.abs(bird - 1.5) * 46 + bird * 18, y + (bird - 2) * 34 + 6 * Math.sin(at * 2 + bird)];
        const size = 16 + 8 * chance(bird);
        const beat = Math.sin(at * 7 + bird * 1.3) * size * 0.6;
        context.moveTo(bx - size, by - beat);
        context.quadraticCurveTo(bx - size * 0.3, by - size * 0.25, bx, by + size * 0.15);
        context.quadraticCurveTo(bx + size * 0.3, by - size * 0.25, bx + size, by - beat);
    }

    context.stroke();
}
