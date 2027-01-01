import type { SKRSContext2D } from "@napi-rs/canvas";
import { face } from "../../paint/figures";
import { clamp01 } from "../../paint/motion";
import { Actor, cheeks, faceBox, type Pose } from "../actor";
import { circles } from "../brush";

/** The streams that come out of his mouth: height, length, turn of the curl. */
const STREAMS = [
    [-64, 300, -1],
    [-14, 420, -1],
    [34, 350, 1],
    [78, 250, 1],
] as const;

export class Wind extends Actor {
    readonly id = "wind";
    readonly about = "the wind, a puffy white head that blows long curls of air to the side it looks at";
    readonly body = { left: -150, right: 330, top: -120, bottom: 120 };
    readonly face = faceBox(-30, -8, 44);

    paint(context: SKRSContext2D, { at, look, shut, facing, strain }: Pose): void {
        context.save();
        context.scale(facing, 1);
        context.lineCap = "round";
        context.lineWidth = 14;

        for (const [index, [y, long, curl]] of STREAMS.entries()) {
            const phase = (at * 0.75 + index * 0.31) % 1;
            const reach = long * (0.8 + 0.4 * strain);
            const [from, to] = [70 + reach * Math.max(0, phase * 1.5 - 0.7), 70 + reach * clamp01(phase * 1.6)];
            context.strokeStyle = index % 2 === 0 ? "#ffffff" : "#d5efff";
            context.globalAlpha = 0.95 * Math.sin(Math.PI * clamp01(phase));
            context.beginPath();
            context.moveTo(from, y);
            context.bezierCurveTo(from + (to - from) * 0.4, y - 16, from + (to - from) * 0.7, y + 14, to, y);

            if (phase > 0.45) {
                const turn = clamp01((phase - 0.45) / 0.25) * 1.5 * Math.PI;
                context.arc(
                    to,
                    y + curl * 24,
                    24,
                    (-curl * Math.PI) / 2,
                    (-curl * Math.PI) / 2 + curl * turn,
                    curl < 0
                );
            }

            context.stroke();
        }

        context.globalAlpha = 1;
        const puff = 1 + 0.03 * Math.sin(at * 5) + 0.05 * strain;
        const balls = [
            [-104, 14, 44],
            [-82, -44, 46],
            [-30, -62, 54],
            [28, -34, 46],
            [30, 26, 50 * puff],
            [-30, 44, 58 * puff],
            [-86, 56, 34],
        ] as const;
        circles(context, balls);
        context.rect(-90, -40, 110, 90);
        context.fillStyle = "#b9dcf5";
        context.fill();
        circles(
            context,
            balls.map(([x, y, radius]) => [x - 3, y - 9, radius * 0.95] as const)
        );
        context.rect(-90, -46, 110, 84);
        context.fillStyle = "#f4fbff";
        context.fill();
        cheeks(context, -22, 0, 44, "#ff9fb0");
        context.scale(facing, 1);
        face(context, facing * -30, -20, 44, { look: { x: facing * 0.8, y: look.y }, shut, mood: "scared" });
        context.restore();
    }
}
