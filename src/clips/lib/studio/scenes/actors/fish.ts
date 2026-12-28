import type { SKRSContext2D } from "@napi-rs/canvas";
import { face } from "../../paint/figures";
import { chance } from "../../paint/motion";
import { Actor, cheeks, faceBox, type Pose } from "../actor";

const LOOKS = [
    ["#ff8f3c", "#ffc46b", "#e8632a"],
    ["#ffcf3f", "#ffe99a", "#e59b1c"],
    ["#ff6f8e", "#ffb3c0", "#d9476e"],
    ["#59d0c4", "#a8f0e4", "#2fa39c"],
] as const;

export class Fish extends Actor {
    readonly id = "fish";
    readonly about = "a round fish that swims to the side it looks at; use count for a shoal";
    readonly body = { left: -178, right: 122, top: -98, bottom: 92 };
    readonly face = faceBox(40, -12, 38);

    paint(context: SKRSContext2D, { at, seed, mood, look, shut, facing }: Pose): void {
        const [body, belly, fin] = LOOKS[Math.floor(chance(seed + 1) * LOOKS.length)] ?? LOOKS[0];
        const wag = Math.sin(at * 7);
        context.save();
        context.scale(facing, 1);
        context.fillStyle = fin;
        context.beginPath();
        context.moveTo(-88, 0);
        context.bezierCurveTo(-130, -20, -150 + wag * 12, -78, -176 + wag * 16, -64);
        context.quadraticCurveTo(-142 + wag * 10, 0, -176 + wag * 16, 60);
        context.bezierCurveTo(-150 + wag * 12, 74, -130, 18, -88, 0);
        context.fill();
        context.beginPath();
        context.moveTo(-52, -60);
        context.quadraticCurveTo(-20, -112, 44, -84);
        context.lineTo(40, -50);
        context.closePath();
        context.fill();
        const outline = () => {
            context.beginPath();
            context.moveTo(-104, 0);
            context.bezierCurveTo(-60, -86, 66, -100, 116, -8);
            context.bezierCurveTo(86, 84, -50, 92, -104, 0);
        };
        outline();
        context.fillStyle = body;
        context.fill();
        context.save();
        outline();
        context.clip();
        context.fillStyle = belly;
        context.beginPath();
        context.ellipse(20, 84, 130, 56, 0, 0, 7);
        context.fill();
        context.fillStyle = "#ffffff";
        context.beginPath();
        context.ellipse(-52, 0, 13, 90, 0.12, 0, 7);
        context.fill();
        context.restore();
        context.save();
        context.translate(-14, 24);
        context.rotate(0.35 + 0.3 * wag);
        context.fillStyle = fin;
        context.beginPath();
        context.ellipse(-22, 0, 32, 16, 0, 0, 7);
        context.fill();
        context.restore();
        cheeks(context, 40, -6, 36, "#ff5d5d");
        context.scale(facing, 1);
        face(context, facing * 40, -12, 38, { mood, look, shut });
        context.restore();
    }
}
