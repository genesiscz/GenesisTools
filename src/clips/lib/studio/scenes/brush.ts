import type { Canvas, SKRSContext2D } from "@napi-rs/canvas";
import { newCanvas } from "../paint/canvas";
import { blend } from "../paint/colors";
import { chance } from "../paint/motion";

/** Large shapes of a place, painted so that a whole picture costs a few milliseconds. */

/** The part of the world that is seen in a layer. */
export interface Box {
    left: number;
    right: number;
    top: number;
    bottom: number;
}
/** Colors by their height in the world, from the top down. */
export type Stops = ReadonlyArray<readonly [y: number, color: string]>;

const STEPS = 400;
const tables = new WeakMap<Stops, string[]>();

/** The color of a wash at a height. Mixed once, because a picture asks for it 480 times. */
export function colorAt(stops: Stops, y: number): string {
    const [first, last] = [stops[0], stops.at(-1)];

    if (!first || !last) {
        return "#000000";
    }

    let table = tables.get(stops);

    if (!table) {
        table = Array.from({ length: STEPS + 1 }, (_, step) => {
            const height = first[0] + ((last[0] - first[0]) * step) / STEPS;
            const next = stops.findIndex(([at]) => at >= height);
            const [below, above] = [stops[next] ?? last, stops[Math.max(0, next - 1)] ?? first];
            const wide = below[0] - above[0];
            return blend(above[1], below[1], wide > 0 ? (height - above[0]) / wide : 0);
        });
        tables.set(stops, table);
    }

    const share = Math.min(1, Math.max(0, (y - first[0]) / (last[0] - first[0])));
    return table[Math.round(share * STEPS)] ?? first[1];
}

/** Four rows of the picture have one color: nobody sees the step, and it takes a third of the time of a real gradient. */
const ROW = 4;

/** Fills the picture from one row to another with the colors of a wash. The rows are those of the picture, not of the world. */
export function wash(
    context: SKRSContext2D,
    box: Box,
    stops: Stops,
    { width, height, from = 0, to = height }: { width: number; height: number; from?: number; to?: number }
): void {
    context.save();
    context.resetTransform();
    const tall = (box.bottom - box.top) / height;

    for (let row = Math.max(0, Math.floor(from / ROW) * ROW); row < Math.min(height, to); row += ROW) {
        context.fillStyle = colorAt(stops, box.top + (row + ROW / 2) * tall);
        context.fillRect(0, row, width, ROW);
    }

    context.restore();
}

/** A calm line that never comes again: hills, dunes, the edge of a layer of stone. */
export const ridge =
    (seed: number, { high, wide }: { high: number; wide: number }) =>
    (x: number) =>
        high *
        (0.62 * Math.sin(x / wide + seed * 7.3) +
            0.28 * Math.sin((x / wide) * 2.3 + seed * 3.1) +
            0.1 * Math.sin((x / wide) * 5.1 + seed * 11));

/** Everything below a line, in one color. */
export function below(
    context: SKRSContext2D,
    box: Box,
    line: (x: number) => number,
    color: string | CanvasGradient,
    step = 20
): void {
    context.beginPath();
    context.moveTo(box.left - step, box.bottom + 4);

    for (let x = Math.floor(box.left / step) * step - step; x <= box.right + step; x += step) {
        context.lineTo(x, line(x));
    }

    context.lineTo(box.right + step, box.bottom + 4);
    context.closePath();
    context.fillStyle = color;
    context.fill();
}

/** A band along a line, as the light on the edge of a hill or foam on a wave. */
export function along(
    context: SKRSContext2D,
    box: Box,
    line: (x: number) => number,
    { color, wide, step = 20 }: { color: string; wide: number; step?: number }
): void {
    context.beginPath();

    for (let x = Math.floor(box.left / step) * step - step; x <= box.right + step; x += step) {
        context.lineTo(x, line(x));
    }

    context.strokeStyle = color;
    context.lineWidth = wide;
    context.lineJoin = "round";
    context.stroke();
}

/** Things that stand at uneven distances for as far as one sees. The same number is always the same thing. */
export function scattered(
    box: Box,
    { gap, seed = 0, room = gap }: { gap: number; seed?: number; room?: number },
    paint: (x: number, index: number, luck: number) => void
): void {
    for (let index = Math.floor((box.left - room) / gap); index <= Math.ceil((box.right + room) / gap); index++) {
        paint((index + 0.8 * (chance(index * 1.7 + seed) - 0.5)) * gap, index, chance(index * 3.1 + seed + 50));
    }
}

const sprites = new Map<string, Canvas>();
/** More than a video needs; an open service draws for days. */
const MOST_SPRITES = 160;

/** A picture that is painted once for each name. */
export function sprite(
    name: string,
    { width, height }: { width: number; height: number },
    paint: (context: SKRSContext2D, canvas: Canvas) => void
): Canvas {
    const known = sprites.get(name);

    if (known) {
        return known;
    }

    if (sprites.size >= MOST_SPRITES) {
        sprites.clear();
    }

    const canvas = newCanvas(Math.ceil(width), Math.ceil(height));
    paint(canvas.getContext("2d"), canvas);
    sprites.set(name, canvas);
    return canvas;
}

/** Soft light around a point. */
export function glow(
    context: SKRSContext2D,
    { x, y, radius, color, strength = 1 }: { x: number; y: number; radius: number; color: string; strength?: number }
): void {
    // A gradient in the size in which it is seen. A small picture that is made larger takes three times as long.
    const soft = context.createRadialGradient(x, y, 0, x, y, radius);
    soft.addColorStop(0, color);
    soft.addColorStop(0.35, `${color}88`);
    soft.addColorStop(1, `${color}00`);
    context.globalAlpha = strength;
    context.fillStyle = soft;
    context.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    context.globalAlpha = 1;
}

/**
 * Shade made of fine dots on what is painted already, thick where `dark` answers 1 and gone where it answers 0. Print has
 * such a grain, and it gives a flat shape a body.
 */
export function dotted(canvas: Canvas, color: string, dark: (x: number, y: number) => number): void {
    const { width, height } = canvas;
    const dots = newCanvas(width, height);
    const inner = dots.getContext("2d");
    const pixels = inner.createImageData(width, height);
    const [red, green, blue] = [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16));
    let noise = 1;

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            // A plain row of random numbers: the same in every run, and fast enough for a million points.
            noise = (noise * 48271) % 2147483647;
            const share = dark(x / width, y / height);
            const at = (y * width + x) * 4;

            if (share > 0) {
                pixels.data[at] = red ?? 0;
                pixels.data[at + 1] = green ?? 0;
                pixels.data[at + 2] = blue ?? 0;
                pixels.data[at + 3] = 255 * Math.min(1, Math.max(0, share + (noise / 2147483647 - 0.5) * 0.55 * share));
            }
        }
    }

    inner.putImageData(pixels, 0, 0);
    const context = canvas.getContext("2d");
    context.save();
    context.resetTransform();
    context.globalCompositeOperation = "source-atop";
    context.drawImage(dots, 0, 0);
    context.restore();
}

/** Circles as one shape. */
export function circles(
    context: SKRSContext2D,
    all: ReadonlyArray<readonly [x: number, y: number, radius: number]>
): void {
    context.beginPath();

    for (const [x, y, radius] of all) {
        context.moveTo(x + radius, y);
        context.arc(x, y, radius, 0, 7);
    }
}

export interface CloudColors {
    light: string;
    middle: string;
    shade: string;
}

/** Where the balls of a heap cloud stand, in a frame of 1000 x 460 with its flat foot at 440. */
function cloudBalls(seed: number): Array<readonly [number, number, number]> {
    const balls: Array<readonly [number, number, number]> = [];
    const top = 360 + 280 * chance(seed);

    for (let ball = 0; ball < 9; ball++) {
        const x = 96 + ball * 101;
        const high = Math.max(0, 1 - Math.abs(x - top) / (x < top ? top : 1000 - top)) ** 0.9;
        const radius = 52 + 84 * high * (0.8 + 0.4 * chance(seed + ball * 3));
        balls.push([
            x + 26 * (chance(seed + ball) - 0.5),
            Math.max(radius + 6, 440 - radius * (1 + 0.95 * high)),
            radius,
        ]);
        // One in the middle, so that no gap shows between the high one and the one at the foot.
        balls.push([x, 440 - radius * (0.86 + 0.42 * high), radius * 0.86]);
        balls.push([x, 440 - Math.min(radius, 66), Math.min(radius, 66)]);
    }

    return balls;
}

/** A heap cloud, 1000 x 460, lit from above. */
export function cloudPicture(seed: number, { light, middle, shade }: CloudColors): Canvas {
    return sprite(`cloud/${seed}/${light}${middle}${shade}`, { width: 1000, height: 460 }, (context, canvas) => {
        const balls = cloudBalls(seed);
        circles(context, balls);
        context.rect(110, 330, 780, 104);
        context.fillStyle = shade;
        context.fill();
        context.globalCompositeOperation = "source-atop";

        for (const [color, up, less] of [
            [middle, 26, 0.98],
            [light, 62, 0.88],
        ] as const) {
            circles(
                context,
                balls.map(([x, y, radius]) => [x - up * 0.35, y - up, radius * less] as const)
            );
            // The middle has no gap between the balls.
            context.rect(190, 300 - up, 600, 100);
            context.fillStyle = color;
            context.fill();
        }

        context.globalCompositeOperation = "source-over";
        dotted(canvas, shade, (_, y) => Math.max(0, (y - 0.5) * 0.9));
    });
}
