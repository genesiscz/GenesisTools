import type { SKRSContext2D } from "@napi-rs/canvas";
import { blend } from "../../paint/colors";
import { face } from "../../paint/figures";
import { Actor, cheeks, faceBox, type Pose } from "../actor";
import { circles, dotted, sprite } from "../brush";

const BALLS = [
    [-96, -20, 74],
    [92, -26, 76],
    [-50, -98, 80],
    [54, -104, 78],
    [0, -10, 96],
    [0, -146, 66],
] as const;

const crown = (night: number) =>
    sprite(`tree/${night}`, { width: 760, height: 660 }, (context, canvas) => {
        const [shade, middle, light] = ["#1f7a4d", "#37a85c", "#63c96b"].map((color) => blend(color, "#1a2a66", night));
        context.translate(380, 440);
        context.scale(2, 2);

        for (const [color, up, less] of [
            [shade, 0, 1],
            [middle, 14, 0.95],
            [light, 34, 0.74],
        ] as const) {
            circles(
                context,
                BALLS.map(([x, y, radius]) => [x - up * 0.4, y - up, radius * less] as const)
            );
            context.fillStyle = color ?? "";
            context.fill();
            context.globalCompositeOperation = "source-atop";
        }

        context.globalCompositeOperation = "source-over";
        dotted(canvas, shade ?? "", (_, y) => Math.max(0, y - 0.45) * 1.2);
    });

export class Tree extends Actor {
    readonly id = "tree";
    readonly about = "a leafy tree with a face";
    readonly body = { left: -172, right: 170, top: -214, bottom: 206 };
    readonly face = faceBox(0, -40, 48);

    paint(context: SKRSContext2D, { at, mood, look, shut, time, strain }: Pose): void {
        const lean = (0.02 + 0.08 * strain) * Math.sin(at * (1.3 + 3 * strain));
        context.fillStyle = time === "night" ? "#4a3a5c" : "#8f5b3a";
        context.beginPath();
        context.moveTo(-24, 40);
        context.quadraticCurveTo(-18, 160, -48, 206);
        context.lineTo(48, 206);
        context.quadraticCurveTo(18, 160, 24, 40);
        context.closePath();
        context.fill();
        context.save();
        context.translate(0, 80);
        context.rotate(lean);
        context.translate(0, -80);
        context.drawImage(crown(time === "night" ? 0.45 : 0), -190, -220, 380, 330);
        cheeks(context, 0, -34, 48);
        face(context, 0, -40, 48, { mood, look, shut });
        context.restore();
    }
}
