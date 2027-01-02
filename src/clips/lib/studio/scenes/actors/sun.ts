import type { SKRSContext2D } from "@napi-rs/canvas";
import { face } from "../../paint/figures";
import { Actor, cheeks, faceBox, type Pose } from "../actor";
import { dotted, glow, sprite } from "../brush";

const RADIUS = 140;

const disc = () =>
    sprite("sun", { width: 580, height: 580 }, (context, canvas) => {
        context.translate(290, 290);
        context.scale(2, 2);
        const body = context.createRadialGradient(-40, -50, 10, 0, 0, RADIUS);
        body.addColorStop(0, "#fff0a0");
        body.addColorStop(0.55, "#ffd23f");
        body.addColorStop(1, "#ffb224");
        context.beginPath();
        context.arc(0, 0, RADIUS, 0, 7);
        context.fillStyle = body;
        context.fill();
        dotted(canvas, "#ff8f1f", (x, y) => Math.max(0, Math.hypot(x - 0.4, y - 0.36) - 0.36) * 2.4);
    });

export class Sun extends Actor {
    readonly id = "sun";
    readonly about = "the sun with a face; it shines, looks down and sinks";
    readonly body = { left: -200, right: 200, top: -200, bottom: 200 };
    readonly face = faceBox(0, 0, 62);

    paint(context: SKRSContext2D, { at, mood, look, shut, shine, time }: Pose): void {
        glow(context, {
            x: 0,
            y: 0,
            radius: 290 + 90 * shine,
            color: time === "day" ? "#fff0b0" : "#ffb45e",
            strength: 0.75 + 0.25 * shine,
        });

        // Two rows of rays that turn against each other.
        for (const [count, reach, wide, color, turns] of [
            [12, 196, 0.13, "#ff9f2e", -0.09],
            [12, 214, 0.1, "#ffc531", 0.13],
        ] as const) {
            context.beginPath();

            for (let ray = 0; ray < count; ray++) {
                const turn = (ray / count) * 2 * Math.PI + at * turns;
                const far = reach + (14 + 34 * shine) * Math.sin(at * (2.2 + 3 * shine) + ray * 2) * 0.5 + 40 * shine;
                context.moveTo(Math.cos(turn - wide) * 134, Math.sin(turn - wide) * 134);
                context.lineTo(Math.cos(turn) * far, Math.sin(turn) * far);
                context.lineTo(Math.cos(turn + wide) * 134, Math.sin(turn + wide) * 134);
            }

            context.fillStyle = color;
            context.fill();
        }

        context.drawImage(disc(), -145, -145, 290, 290);
        cheeks(context, 0, 6, 62, "#ff7a4d");
        face(context, 0, 0, 62, { mood, look, shut });
    }
}
