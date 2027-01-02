import type { SKRSContext2D } from "@napi-rs/canvas";
import { face } from "../../paint/figures";
import { Actor, cheeks, faceBox, type Pose } from "../actor";
import { dotted, sprite } from "../brush";

const SKIN = { light: "#a9b9d6", middle: "#8ea1c4", dark: "#6f82a8", ear: "#c9a3c4" };

const trunkOf = (context: SKRSContext2D, lift: number, wide: number, color: string) => {
    context.beginPath();
    context.moveTo(150, 6);
    context.bezierCurveTo(214, 40, 196, 116 - lift * 40, 236 - lift * 10, 110 - lift * 90);
    context.bezierCurveTo(256, 98 - lift * 120, 262, 70 - lift * 130, 250, 50 - lift * 130);
    context.strokeStyle = color;
    context.lineWidth = wide;
    context.lineCap = "round";
    context.stroke();
};

const torso = () =>
    sprite("elephant-body", { width: 800, height: 520 }, (context, canvas) => {
        context.translate(420, 260);
        context.scale(2, 2);
        context.fillStyle = SKIN.middle;
        context.beginPath();
        context.ellipse(-46, 4, 142, 106, 0, 0, 7);
        context.fill();
        dotted(canvas, SKIN.dark, (x, y) => Math.max(0, y - 0.46) * 1.7 + Math.max(0, 0.3 - x));
    });

/** From the side, with the head turned to us. It looks to the right. */
export class Elephant extends Actor {
    readonly id = "elephant";
    readonly about = "an elephant, for a weight or a size that everybody knows; use count for many";
    readonly body = { left: -200, right: 262, top: -130, bottom: 178 };
    readonly face = faceBox(104, -34, 38);

    paint(context: SKRSContext2D, { at, mood, look, shut, facing, walked, arms }: Pose): void {
        context.save();
        context.scale(facing, 1);
        const leg = (x: number, color: string, phase: number) => {
            const step = walked === null ? 0 : Math.sin(walked / 46 + phase) * 20;
            context.fillStyle = color;
            context.beginPath();
            context.moveTo(x - 29, 60);
            context.lineTo(x + 29, 60);
            context.lineTo(x + step + 31, 172);
            context.quadraticCurveTo(x + step, 184, x + step - 31, 172);
            context.closePath();
            context.fill();
            context.fillStyle = "#e4e9f5";
            context.beginPath();

            for (const toe of [-17, 0, 17]) {
                context.moveTo(x + step + toe + 7, 172);
                context.arc(x + step + toe, 172, 7, Math.PI, 0);
            }

            context.fill();
        };
        leg(-104, SKIN.dark, 1.6);
        leg(24, SKIN.dark, 4.4);
        context.strokeStyle = SKIN.dark;
        context.lineWidth = 10;
        context.lineCap = "round";
        context.beginPath();
        context.moveTo(-180, -10);
        context.quadraticCurveTo(-206 + 10 * Math.sin(at * 4), 30, -190 + 14 * Math.sin(at * 4), 66);
        context.stroke();
        context.drawImage(torso(), -210, -130, 400, 260);
        leg(-60, SKIN.middle, 0);
        leg(64, SKIN.middle, 3.1);
        const flap = 0.08 * Math.sin(at * 3.1);

        for (const [side, x] of [
            [-1, 30],
            [1, 172],
        ] as const) {
            context.save();
            context.translate(x, -38);
            context.rotate(side * (0.12 + flap));
            context.beginPath();
            context.ellipse(side * 34, 6, 56, 74, side * 0.2, 0, 7);
            context.fillStyle = SKIN.dark;
            context.fill();
            context.beginPath();
            context.ellipse(side * 32, 10, 38, 54, side * 0.2, 0, 7);
            context.fillStyle = SKIN.ear;
            context.fill();
            context.restore();
        }

        context.beginPath();
        context.ellipse(102, -34, 84, 82, 0, 0, 7);
        context.fillStyle = SKIN.light;
        context.fill();
        const lift = arms === "up" || arms === "wave" || arms === "hold" ? 1 : 0.15 + 0.12 * Math.sin(at * 1.7);
        trunkOf(context, lift, 46, SKIN.middle);
        trunkOf(context, lift, 34, SKIN.light);
        context.strokeStyle = "#fffdf2";
        context.lineWidth = 15;
        context.beginPath();
        context.moveTo(72, 32);
        context.quadraticCurveTo(76, 62, 104, 62);
        context.stroke();
        cheeks(context, 102, -24, 40);
        context.scale(facing, 1);
        face(context, facing * 102, -38, 38, { mood, look, shut });
        context.restore();
    }
}
