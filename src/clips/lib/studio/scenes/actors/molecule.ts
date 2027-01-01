import type { SKRSContext2D } from "@napi-rs/canvas";
import { blend, darker, lighter } from "../../paint/colors";
import { face } from "../../paint/figures";
import { Actor, COLORS, faceBox, type Pose, TINTS } from "../actor";
import { dotted, sprite } from "../brush";

const RADIUS = 62;

export const ball = (color: string, radius = RADIUS) =>
    sprite(`ball/${color}/${radius}`, { width: radius * 4 + 12, height: radius * 4 + 12 }, (context, canvas) => {
        context.translate(radius * 2 + 6, radius * 2 + 6);
        context.scale(2, 2);
        const body = context.createRadialGradient(-radius * 0.35, -radius * 0.4, 2, 0, 0, radius);
        body.addColorStop(0, lighter(color, 0.55));
        body.addColorStop(0.55, color);
        body.addColorStop(1, darker(color, 0.2));
        context.beginPath();
        context.arc(0, 0, radius, 0, 7);
        context.fillStyle = body;
        context.fill();
        dotted(
            canvas,
            blend(color, "#1a1450", 0.5),
            (x, y) => Math.max(0, Math.hypot(x - 0.38, y - 0.34) - 0.36) * 1.8
        );
        context.beginPath();
        context.ellipse(-radius * 0.4, -radius * 0.5, radius * 0.2, radius * 0.12, -0.7, 0, 7);
        context.fillStyle = "#ffffffd0";
        context.fill();
    });

/** Two equal balls: oxygen and nitrogen of the air look like that. */
export class Molecule extends Actor {
    readonly id = "molecule";
    readonly about = "a tiny molecule of gas, two balls that hold together, with a small face; use count for many";
    readonly body = { left: -104, right: 104, top: -66, bottom: 66 };
    readonly face = faceBox(-40, -2, 30);
    override readonly plays = 1.4;
    override readonly colors = COLORS.filter((color) => color !== "rainbow");

    paint(context: SKRSContext2D, { at, seed, mood, look, shut, color, scale }: Pose): void {
        const tint = color === "own" || color === "rainbow" ? "#7fd8c8" : TINTS[color];
        const turn = 0.35 * Math.sin(at * 0.9 + seed);
        context.save();
        context.rotate(turn);
        context.drawImage(ball(blend(tint, "#1a1450", 0.12)), 40 - 65, -65, 130, 130);
        context.drawImage(ball(tint), -40 - 65, -65, 130, 130);

        if (scale > 0.3) {
            context.translate(-40, -2);
            context.rotate(-turn);
            face(context, 0, 0, 30, { mood, look, shut });
        }

        context.restore();
    }
}
