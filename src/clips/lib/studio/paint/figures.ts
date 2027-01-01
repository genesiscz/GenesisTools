import type { Canvas, SKRSContext2D } from "@napi-rs/canvas";
import { newCanvas } from "./canvas";
import { darker, lighter } from "./colors";

/** The little people of the drawings: anything gets a face, so that a viewer feels with it. */

const INK = "#16161d";
export type Mood = "calm" | "happy" | "strain" | "bored" | "scared" | "sad";
export interface Face {
    /** Where the eyes look, -1 to 1 each way. */
    look?: { x: number; y: number };
    shut?: boolean;
    mood?: Mood;
}

/** Two eyes and a mouth. `size` is the width of one eye. */
export function face(
    context: SKRSContext2D,
    x: number,
    y: number,
    size: number,
    { look = { x: 0, y: 0 }, shut = false, mood = "calm" }: Face
): void {
    const tall = size * { calm: 1.15, happy: 1.15, strain: 0.8, bored: 0.72, scared: 1.45, sad: 1.1 }[mood];
    context.save();
    context.translate(x, y);
    context.lineCap = "round";
    context.lineJoin = "round";
    context.strokeStyle = INK;
    context.lineWidth = size * 0.13;

    for (const side of [-1, 1]) {
        const middle = side * size * 0.64;

        if (shut) {
            context.beginPath();
            context.arc(middle, -tall * 0.05, size * 0.34, 0.15 * Math.PI, 0.85 * Math.PI, mood === "happy");
            context.stroke();
            continue;
        }

        context.save();
        context.beginPath();
        context.ellipse(middle, 0, size / 2, tall / 2, 0, 0, 7);
        context.fillStyle = "#ffffff";
        context.fill();
        context.stroke();
        context.clip();
        const pupil = size * (mood === "scared" ? 0.17 : 0.27);
        const [px, py] = [middle + look.x * size * 0.2, look.y * tall * 0.24];
        context.beginPath();
        context.arc(px, py, pupil, 0, 7);
        context.fillStyle = INK;
        context.fill();
        context.beginPath();
        context.arc(px + pupil * 0.35, py - pupil * 0.4, pupil * 0.34, 0, 7);
        context.fillStyle = "#ffffff";
        context.fill();

        if (mood === "bored") {
            context.fillStyle = "#00000030";
            context.fillRect(middle - size, -tall, size * 2, tall * 0.82);
        }

        context.restore();

        if (mood === "strain" || mood === "scared" || mood === "sad") {
            const [inner, outer] = mood === "strain" ? [0.1, 0.34] : [0.42, 0.16];
            context.beginPath();
            context.moveTo(middle - side * size * 0.42, -tall / 2 - size * inner);
            context.lineTo(middle + side * size * 0.42, -tall / 2 - size * outer);
            context.stroke();
        }
    }

    mouth(context, size, tall, mood);
    context.restore();
}

function mouth(context: SKRSContext2D, size: number, tall: number, mood: Mood): void {
    const y = tall / 2 + size * 0.42;
    context.beginPath();

    switch (mood) {
        case "happy":
            context.arc(0, y - size * 0.2, size * 0.42, 0.08 * Math.PI, 0.92 * Math.PI);
            context.closePath();
            context.fillStyle = "#7a1f35";
            context.fill();
            break;
        case "calm":
            context.arc(0, y - size * 0.22, size * 0.32, 0.2 * Math.PI, 0.8 * Math.PI);
            break;
        case "strain":
            // Teeth together.
            context.roundRect(-size * 0.42, y - size * 0.16, size * 0.84, size * 0.36, size * 0.14);
            context.fillStyle = "#ffffff";
            context.fill();

            for (const line of [-0.2, 0, 0.2]) {
                context.moveTo(size * line, y - size * 0.16);
                context.lineTo(size * line, y + size * 0.2);
            }

            break;
        case "sad":
            context.arc(0, y + size * 0.3, size * 0.3, 1.2 * Math.PI, 1.8 * Math.PI);
            break;
        case "bored":
            context.moveTo(-size * 0.28, y);
            context.lineTo(size * 0.28, y);
            break;
        case "scared":
            context.ellipse(0, y + size * 0.04, size * 0.2, size * 0.28, 0, 0, 7);
            context.fillStyle = "#7a1f35";
            context.fill();
            break;
    }

    context.stroke();
}

/** A droplet of a cloud. It is a ball: only a drop that hangs on something has a tip. */
export function droplet(
    context: SKRSContext2D,
    options: { x: number; y: number; radius: number; color: string; squash?: number; face?: Face; edge?: number }
): void {
    const { x, y, radius, color, squash = 0, edge = radius * 0.1 } = options;
    context.save();
    context.translate(x, y);
    context.scale(1 + squash, 1 - squash);
    context.beginPath();
    context.arc(0, 0, radius + edge, 0, 7);
    context.fillStyle = "#ffffff";
    context.fill();
    const body = context.createRadialGradient(-radius * 0.35, -radius * 0.45, radius * 0.1, 0, 0, radius * 1.05);
    body.addColorStop(0, lighter(color, 0.55));
    body.addColorStop(0.45, color);
    body.addColorStop(1, darker(color, 0.28));
    context.beginPath();
    context.arc(0, 0, radius, 0, 7);
    context.fillStyle = body;
    context.fill();
    // The light on the wet side, and what shines back from below.
    context.beginPath();
    context.ellipse(-radius * 0.42, -radius * 0.52, radius * 0.24, radius * 0.13, -0.7, 0, 7);
    context.fillStyle = "#ffffffd9";
    context.fill();
    context.beginPath();
    context.arc(0, 0, radius * 0.82, 0.18 * Math.PI, 0.5 * Math.PI);
    context.strokeStyle = "#ffffff55";
    context.lineWidth = radius * 0.08;
    context.lineCap = "round";
    context.stroke();

    if (options.face) {
        face(context, 0, radius * 0.02, radius * 0.5, options.face);
    }

    context.restore();
}

/** An elephant from the side, 200 x 150, that looks to the right. */
export function elephant(color: string): Canvas {
    const canvas = newCanvas(400, 300);
    const context = canvas.getContext("2d");
    const [dark, light] = [darker(color, 0.2), lighter(color, 0.3)];
    context.scale(2, 2);
    context.lineCap = "round";
    const blob = (fill: string, x: number, y: number, wide: number, tall: number, turn = 0) => {
        context.beginPath();
        context.ellipse(x, y, wide, tall, turn, 0, 7);
        context.fillStyle = fill;
        context.fill();
    };
    const leg = (fill: string, x: number) => {
        context.beginPath();
        context.roundRect(x, 88, 25, 54, 9);
        context.fillStyle = fill;
        context.fill();
    };
    leg(dark, 58);
    leg(dark, 104);
    context.beginPath();
    context.moveTo(26, 66);
    context.quadraticCurveTo(12, 80, 16, 98);
    context.strokeStyle = dark;
    context.lineWidth = 6;
    context.stroke();
    blob(color, 80, 72, 60, 46);
    leg(color, 38);
    leg(color, 88);
    context.fillStyle = lighter(color, 0.75);

    for (const x of [42, 50, 92, 100]) {
        context.beginPath();
        context.ellipse(x + 3, 140, 3.4, 3, 0, 0, 7);
        context.fill();
    }

    // The trunk swings up at its end, because a hanging one is a sad elephant.
    context.beginPath();
    context.moveTo(160, 62);
    context.bezierCurveTo(184, 80, 166, 122, 186, 116);
    context.strokeStyle = color;
    context.lineWidth = 17;
    context.stroke();
    blob(color, 140, 52, 34, 34);
    context.beginPath();
    context.moveTo(153, 78);
    context.quadraticCurveTo(164, 92, 174, 84);
    context.strokeStyle = "#fffdf2";
    context.lineWidth = 7;
    context.stroke();
    blob(dark, 112, 54, 27, 34, 0.15);
    blob(light, 113, 56, 18, 25, 0.15);
    blob("#ffffff", 150, 44, 8.5, 9.5);
    blob(INK, 152, 45, 4.6, 5);
    blob("#ffffff", 153.6, 43, 1.6, 1.6);
    return canvas;
}

/** A small person from behind the camera's side who looks up. The feet stand at x, y; `size` is the height. */
export function onlooker(
    context: SKRSContext2D,
    x: number,
    y: number,
    size: number,
    options: { shirt: string; mood: Mood; lean?: number; shut?: boolean }
): void {
    const { shirt, mood, lean = 0, shut } = options;
    context.save();
    context.translate(x, y);
    context.scale(size / 200, size / 200);
    context.rotate(lean);
    context.lineCap = "round";
    context.lineJoin = "round";

    // First all shapes in white and wide, as the edge of a sticker, then the person.
    for (const edge of [true, false]) {
        const paint = (color: string, wide: number) => {
            context.strokeStyle = edge ? "#ffffff" : color;
            context.lineWidth = wide + (edge ? 18 : 0);
        };
        const line = (color: string, wide: number, points: number[][]) => {
            paint(color, wide);
            context.beginPath();

            for (const [px = 0, py = 0] of points) {
                context.lineTo(px, py);
            }

            context.stroke();
        };
        line("#2b3a67", 22, [
            [-15, -62],
            [-17, -8],
        ]);
        line("#2b3a67", 22, [
            [15, -62],
            [17, -8],
        ]);
        line(shirt, 46, [
            [0, -106],
            [0, -76],
        ]);
        line(shirt, 17, [
            [-22, -112],
            [-46, -138],
            [-32, -164],
        ]);
        line(shirt, 17, [
            [22, -112],
            [46, -138],
            [32, -164],
        ]);
        context.beginPath();
        context.arc(0, -158, 34 + (edge ? 9 : 0), 0, 7);
        context.fillStyle = edge ? "#ffffff" : "#ffd3ad";
        context.fill();
    }

    context.beginPath();
    context.arc(0, -162, 35, 0.95 * Math.PI, 2.05 * Math.PI);
    context.fillStyle = "#5b3420";
    context.fill();
    face(context, 0, -160, 17, { look: { x: 0, y: -1 }, mood, shut });
    context.restore();
}
