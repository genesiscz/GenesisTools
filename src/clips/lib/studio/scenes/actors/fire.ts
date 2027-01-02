import type { SKRSContext2D } from "@napi-rs/canvas";
import { face } from "../../paint/figures";
import { Actor, cheeks, faceBox, type Pose } from "../actor";
import { glow } from "../brush";

/** A flame with three tongues. Its foot stands still and its tips dance. */
function tongue(context: SKRSContext2D, at: number, size: number, seed: number): void {
    const [a, b, c] = [Math.sin(at * 8 + seed), Math.sin(at * 6.1 + seed * 2), Math.sin(at * 9.7 + seed * 3)];
    context.beginPath();
    context.moveTo(-46 * size, 112);
    context.bezierCurveTo(-128 * size, 70, -120 * size, -10 * size, -84 * size + 10 * a, -78 * size - 10 * b);
    context.bezierCurveTo(-74 * size, -40 * size, -52 * size, -36 * size, -44 * size, -44 * size);
    context.bezierCurveTo(
        -50 * size,
        -110 * size,
        -14 * size + 12 * b,
        -140 * size,
        6 * size + 16 * c,
        -186 * size - 14 * a
    );
    context.bezierCurveTo(24 * size, -130 * size, 64 * size, -100 * size, 56 * size, -34 * size);
    context.bezierCurveTo(70 * size, -44 * size, 80 * size, -62 * size, 82 * size + 10 * b, -92 * size - 8 * c);
    context.bezierCurveTo(118 * size, -30 * size, 134 * size, 66, 46 * size, 112);
    context.quadraticCurveTo(0, 122, -46 * size, 112);
    context.closePath();
}

export class Fire extends Actor {
    readonly id = "fire";
    readonly about = "a flame with a face, for heat and burning";
    readonly body = { left: -120, right: 122, top: -200, bottom: 116 };
    readonly face = faceBox(0, 26, 46);
    override readonly plays = 1.2;

    paint(context: SKRSContext2D, { at, mood, look, shut, shine }: Pose): void {
        glow(context, {
            x: 0,
            y: -10,
            radius: 260 + 60 * shine + 8 * Math.sin(at * 9),
            color: "#ffb04a",
            strength: 0.7,
        });

        for (const [color, size, seed] of [
            ["#ff5a2e", 1, 0],
            ["#ff9a2b", 0.8, 2],
            ["#ffd84a", 0.58, 4],
        ] as const) {
            tongue(context, at, size, seed);
            context.fillStyle = color;
            context.fill();
        }

        cheeks(context, 0, 30, 46, "#ff5d3d");
        face(context, 0, 26, 46, { mood, look, shut });
    }
}
