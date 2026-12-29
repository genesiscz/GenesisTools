import type { SKRSContext2D } from "@napi-rs/canvas";
import { face } from "../../paint/figures";
import { Actor, cheeks, faceBox, type Pose } from "../actor";
import { dotted, sprite } from "../brush";
import { arms, legs } from "../limbs";

const BODY = {
    shoulder: { x: 80, y: 24 },
    hip: { x: 38, y: 76, long: 46 },
    size: 1,
    color: "#6f7fb8",
    hand: "#ffffff",
};

/** A cube with rounded edges, a little from above and from the right. */
const cube = () =>
    sprite("salt", { width: 480, height: 480 }, (context, canvas) => {
        context.translate(220, 260);
        context.scale(2, 2);
        const side = (color: string, points: ReadonlyArray<readonly [number, number]>) => {
            context.beginPath();

            for (const [x, y] of points) {
                context.lineTo(x, y);
            }

            context.closePath();
            context.fillStyle = color;
            context.strokeStyle = color;
            context.lineJoin = "round";
            context.lineWidth = 18;
            context.stroke();
            context.fill();
        };
        side("#b9c6ee", [
            [76, -70],
            [104, -100],
            [104, 48],
            [76, 74],
        ]);
        side("#ffffff", [
            [-74, -76],
            [-46, -106],
            [104, -106],
            [76, -76],
        ]);
        side("#e6ecff", [
            [-74, -72],
            [74, -72],
            [74, 74],
            [-74, 74],
        ]);
        dotted(canvas, "#aab8e8", (x, y) => Math.max(0, y - 0.55) * 1.5 + Math.max(0, x - 0.78) * 1.2);
        // Clear stone: two lines of light run over the front.
        context.globalCompositeOperation = "source-atop";
        context.fillStyle = "#ffffffb0";
        context.beginPath();
        context.moveTo(-84, -20);
        context.lineTo(-20, -84);
        context.lineTo(12, -84);
        context.lineTo(-84, 12);
        context.closePath();
        context.moveTo(-84, 32);
        context.lineTo(32, -84);
        context.lineTo(42, -84);
        context.lineTo(-84, 42);
        context.closePath();
        context.fill();
    });

export class Salt extends Actor {
    readonly id = "salt";
    readonly about = "a crystal of salt, a clear white cube with arms and legs";
    readonly body = { left: -92, right: 114, top: -116, bottom: 124 };
    readonly face = faceBox(0, 6, 44);
    override readonly plays = 1.3;

    paint(context: SKRSContext2D, pose: Pose): void {
        const { at, mood, look, shut, facing, walked } = pose;
        legs(context, BODY, walked ?? 0, walked !== null);
        context.drawImage(cube(), -110, -130, 240, 240);
        arms(context, BODY, { pose: pose.arms, at, side: facing });
        cheeks(context, 0, 8, 42);
        face(context, 0, 4, 44, { mood, look, shut });
    }
}
