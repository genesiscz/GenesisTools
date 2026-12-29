import type { SKRSContext2D } from "@napi-rs/canvas";
import { face } from "../../paint/figures";
import { chance } from "../../paint/motion";
import { Actor, cheeks, faceBox, type Pose } from "../actor";

const WALLS = ["#ffe3b3", "#ffd0c2", "#cfe8ff", "#e3dcff"] as const;
const ROOFS = ["#e8503f", "#d9643a", "#3f6fc4", "#8a55b8"] as const;

export class House extends Actor {
    readonly id = "house";
    readonly about = "a small house with a face, a door and a chimney, for a home or for size";
    readonly body = { left: -178, right: 178, top: -196, bottom: 170 };
    readonly face = faceBox(0, 0, 48);

    paint(context: SKRSContext2D, { at, seed, mood, look, shut, time }: Pose): void {
        const kind = Math.floor(chance(seed + 3) * WALLS.length);
        const roof = ROOFS[kind] ?? ROOFS[0];
        context.fillStyle = "#b5563f";
        context.fillRect(74, -178, 40, 90);
        context.fillStyle = "#ffffffc0";

        for (let puff = 0; puff < 3; puff++) {
            const share = (at * 0.35 + puff / 3) % 1;
            context.globalAlpha = 0.8 * (1 - share);
            context.beginPath();
            context.arc(94 + 34 * share + 10 * Math.sin(at + puff), -186 - 96 * share, 12 + 24 * share, 0, 7);
            context.fill();
        }

        context.globalAlpha = 1;
        context.fillStyle = WALLS[kind] ?? WALLS[0];
        context.fillRect(-138, -74, 276, 244);
        context.fillStyle = "#00000014";
        context.fillRect(-138, -74, 276, 34);
        context.fillRect(94, -74, 44, 244);
        context.beginPath();
        context.moveTo(-178, -62);
        context.lineTo(0, -196);
        context.lineTo(178, -62);
        context.quadraticCurveTo(178, -44, 158, -44);
        context.lineTo(-158, -44);
        context.quadraticCurveTo(-178, -44, -178, -62);
        context.fillStyle = roof;
        context.fill();
        context.strokeStyle = "#ffffff38";
        context.lineWidth = 9;
        context.beginPath();

        for (const [y, half] of [
            [-146, 58],
            [-108, 106],
            [-72, 150],
        ] as const) {
            context.moveTo(-half, y);
            context.lineTo(half, y);
        }

        context.stroke();
        // The door is under the face, as if it could speak.
        context.fillStyle = "#6a4632";
        context.beginPath();
        context.roundRect(-34, 88, 68, 84, [32, 32, 0, 0]);
        context.fill();
        context.fillStyle = "#ffd45c";
        context.beginPath();
        context.arc(20, 134, 6, 0, 7);
        context.fill();

        for (const side of [-1, 1]) {
            context.fillStyle = "#ffffff";
            context.fillRect(side * 90 - 28, 88, 56, 54);
            context.fillStyle = time === "night" ? "#ffdf6b" : "#8fd0f5";
            context.fillRect(side * 90 - 21, 95, 42, 40);
        }

        cheeks(context, 0, 0, 48);
        face(context, 0, 0, 48, { mood, look, shut });
    }
}
