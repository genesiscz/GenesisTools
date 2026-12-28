import type { SKRSContext2D } from "@napi-rs/canvas";
import { face } from "../../paint/figures";
import { Actor, cheeks, faceBox, type Pose } from "../actor";
import { dotted, glow, sprite } from "../brush";

const disc = () =>
    sprite("moon", { width: 520, height: 520 }, (context, canvas) => {
        context.translate(260, 260);
        context.scale(2, 2);
        context.beginPath();
        context.arc(0, 0, 124, 0, 7);
        context.fillStyle = "#fff3cf";
        context.fill();
        context.globalCompositeOperation = "source-atop";

        for (const [x, y, radius] of [
            [-70, -62, 24],
            [66, -78, 16],
            [84, 30, 26],
            [-88, 44, 14],
            [10, 92, 20],
            [-20, -96, 11],
        ] as const) {
            context.beginPath();
            context.arc(x, y, radius, 0, 7);
            context.fillStyle = "#e8d5a4";
            context.fill();
            context.beginPath();
            context.arc(x + radius * 0.14, y + radius * 0.16, radius * 0.8, 0, 7);
            context.fillStyle = "#f3e3b8";
            context.fill();
        }

        context.globalCompositeOperation = "source-over";
        dotted(canvas, "#c9ae86", (x, y) => Math.max(0, Math.hypot(x - 0.36, y - 0.34) - 0.38) * 2);
    });

export class Moon extends Actor {
    readonly id = "moon";
    readonly about = "the moon with a sleepy face, for the night";
    readonly body = { left: -126, right: 126, top: -126, bottom: 126 };
    readonly face = faceBox(0, 0, 50);
    override readonly plays = 1.25;

    paint(context: SKRSContext2D, { mood, look, shut }: Pose): void {
        glow(context, { x: 0, y: 0, radius: 250, color: "#cfd8ff", strength: 0.6 });
        context.drawImage(disc(), -130, -130, 260, 260);
        cheeks(context, 0, 4, 50, "#ffab8f");
        face(context, 0, 0, 50, { mood, look, shut });
    }
}
