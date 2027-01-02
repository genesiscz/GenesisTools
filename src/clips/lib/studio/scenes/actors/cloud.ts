import type { SKRSContext2D } from "@napi-rs/canvas";
import { blend } from "../../paint/colors";
import { face } from "../../paint/figures";
import { Actor, cheeks, faceBox, type Pose } from "../actor";
import { circles, dotted, sprite } from "../brush";

const BALLS = [
    [-168, 34, 62],
    [-96, -12, 88],
    [6, -62, 112],
    [112, -22, 90],
    [176, 36, 60],
    [-60, 42, 62],
    [40, 40, 64],
    [110, 42, 60],
    [-120, 50, 50],
] as const;

const COLORS = {
    day: ["#ffffff", "#f1f8ff", "#c5dcf3"],
    sunset: ["#ffe9d2", "#ffc6ac", "#d9809f"],
    night: ["#c3cff5", "#9fb0e6", "#6f82c4"],
} as const;

/** `dark` 0..1: how full of rain it is. */
const heap = (time: Pose["time"], dark: number) =>
    sprite(`cloud-actor/${time}/${dark}`, { width: 1000, height: 600 }, (context, canvas) => {
        const [light, middle, shade] = COLORS[time].map((color) => blend(color, "#46587f", dark * 0.62));
        context.translate(500, 372);
        context.scale(2, 2);
        circles(context, BALLS);
        context.fillStyle = shade ?? "";
        context.fill();
        context.globalCompositeOperation = "source-atop";

        for (const [color, up, less] of [
            [middle, 16, 0.97],
            [light, 38, 0.86],
        ] as const) {
            circles(
                context,
                BALLS.map(([x, y, radius]) => [x - up * 0.3, y - up, radius * less] as const)
            );
            context.fillStyle = color ?? "";
            context.fill();
        }

        context.globalCompositeOperation = "source-over";
        dotted(canvas, shade ?? "", (_, y) => Math.max(0, y - 0.45) * 1.1);
    });

export class Cloud extends Actor {
    readonly id = "cloud";
    readonly about = "a heap cloud with a face; heavy, it gets dark and rains";
    readonly body = { left: -232, right: 238, top: -176, bottom: 104 };
    readonly face = faceBox(6, -8, 54);

    paint(context: SKRSContext2D, { at, mood, look, shut, strain, time }: Pose): void {
        const dark = Math.round(strain * 6) / 6;
        const wobble = 0.012 * Math.sin(at * 2.2);
        context.save();
        context.scale(1 + wobble, 1 - wobble);
        context.drawImage(heap(time, dark), -250, -186, 500, 300);
        context.restore();
        cheeks(context, 6, -6, 54);
        face(context, 6, -8, 54, { mood, look, shut });
    }
}
