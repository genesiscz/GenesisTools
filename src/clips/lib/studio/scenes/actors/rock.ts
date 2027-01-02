import type { SKRSContext2D } from "@napi-rs/canvas";
import { face } from "../../paint/figures";
import { Actor, cheeks, faceBox, type Pose } from "../actor";
import { dotted, sprite } from "../brush";
import { arms, legs } from "../limbs";

const BODY = {
    shoulder: { x: 108, y: 26 },
    hip: { x: 52, y: 80, long: 42 },
    size: 1.05,
    color: "#59586e",
    hand: "#cfccd8",
};

type Corner = readonly [number, number];
const OUTLINE: readonly Corner[] = [
    [-122, 84],
    [-134, 14],
    [-92, -58],
    [-26, -98],
    [58, -86],
    [116, -30],
    [132, 40],
    [110, 86],
];
/** Flat sides that catch the light in another way than the front. */
const SIDES: ReadonlyArray<readonly [string, readonly Corner[]]> = [
    ["#c9c6d6", [OUTLINE[2] ?? [0, 0], OUTLINE[3] ?? [0, 0], [34, -58], [-52, -34]]],
    ["#b7b4c8", [OUTLINE[3] ?? [0, 0], OUTLINE[4] ?? [0, 0], [34, -58]]],
    ["#7d7b94", [OUTLINE[4] ?? [0, 0], OUTLINE[5] ?? [0, 0], OUTLINE[6] ?? [0, 0], [86, 22], [34, -58]]],
    ["#6c6a84", [OUTLINE[6] ?? [0, 0], OUTLINE[7] ?? [0, 0], [86, 22]]],
];

const stone = () =>
    sprite("rock", { width: 600, height: 440 }, (context, canvas) => {
        context.translate(300, 230);
        context.scale(2, 2);
        const shape = (color: string, corners: readonly Corner[]) => {
            context.beginPath();

            for (const [x, y] of corners) {
                context.lineTo(x, y);
            }

            context.closePath();
            context.fillStyle = color;
            context.fill();
        };
        context.lineJoin = "round";
        context.lineWidth = 16;
        context.strokeStyle = "#9896ad";
        shape("#9896ad", OUTLINE);
        context.stroke();

        for (const [color, corners] of SIDES) {
            shape(color, corners);
        }

        dotted(canvas, "#56546c", (x, y) => Math.max(0, y - 0.5) * 0.9 + 0.05 * x);
        context.fillStyle = "#6f6d88";

        for (const [x, y, size] of [
            [-88, 34, 9],
            [-70, 58, 5],
            [70, 62, 8],
            [-8, -72, 5],
        ] as const) {
            context.beginPath();
            context.ellipse(x, y, size, size * 0.6, 0.3, 0, 7);
            context.fill();
        }
    });

export class Rock extends Actor {
    readonly id = "rock";
    readonly about = "a grey stone with arms and legs";
    readonly body = { left: -142, right: 140, top: -106, bottom: 128 };
    readonly face = faceBox(-8, 6, 48);
    override readonly plays = 1.15;

    paint(context: SKRSContext2D, pose: Pose): void {
        const { at, mood, look, shut, facing, walked } = pose;
        legs(context, BODY, walked ?? 0, walked !== null);
        context.drawImage(stone(), -150, -115, 300, 220);
        arms(context, BODY, { pose: pose.arms, at, side: facing });
        cheeks(context, -8, 8, 46);
        face(context, -8, 6, 48, { mood, look, shut });
    }
}
