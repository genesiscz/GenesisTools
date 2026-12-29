import type { SKRSContext2D } from "@napi-rs/canvas";
import { darker } from "../../paint/colors";
import { face } from "../../paint/figures";
import { chance } from "../../paint/motion";
import { Actor, cheeks, faceBox, type Pose } from "../actor";
import { circles } from "../brush";
import { arms, legs } from "../limbs";

const LOOKS = [
    { skin: "#ffcfa3", hair: "#6b3d22", shirt: "#ff6f7d", trousers: "#2f4c8f" },
    { skin: "#c98a5b", hair: "#2b1c18", shirt: "#ffc93c", trousers: "#3b3f73" },
    { skin: "#ffdcbd", hair: "#e08a3a", shirt: "#3fbf8f", trousers: "#54408a" },
    { skin: "#8f5b3c", hair: "#1c1418", shirt: "#5aa9ff", trousers: "#7a3f5c" },
] as const;

/** A child with a large head, because a face has to be read on a phone. */
export class Person extends Actor {
    readonly id = "person";
    readonly about =
        "a child who looks, points, is surprised; for the viewer himself or to show how large something is";
    readonly body = { left: -92, right: 92, top: -178, bottom: 176 };
    readonly face = faceBox(0, -84, 40);
    override readonly plays = 1.12;

    paint(context: SKRSContext2D, { at, seed, mood, look, shut, facing, walked, arms: pose }: Pose): void {
        const { skin, hair, shirt, trousers } = LOOKS[Math.floor(chance(seed + 5) * LOOKS.length)] ?? LOOKS[0];
        const nod = 3 * Math.sin(at * 2.3);
        legs(
            context,
            { shoulder: { x: 0, y: 0 }, hip: { x: 24, y: 92, long: 74 }, size: 1.25, color: trousers, hand: skin },
            walked ?? 0,
            walked !== null
        );
        context.fillStyle = shirt;
        context.beginPath();
        context.moveTo(-34, 0);
        context.quadraticCurveTo(0, -20, 34, 0);
        context.lineTo(48, 98);
        context.quadraticCurveTo(0, 116, -48, 98);
        context.closePath();
        context.fill();
        context.fillStyle = darker(shirt, 0.14);
        context.beginPath();
        context.moveTo(-46, 78);
        context.quadraticCurveTo(0, 96, 46, 78);
        context.lineTo(48, 98);
        context.quadraticCurveTo(0, 116, -48, 98);
        context.closePath();
        context.fill();
        arms(context, { shoulder: { x: 38, y: 18 }, size: 1.05, color: shirt, hand: skin }, { pose, at, side: facing });
        context.save();
        context.translate(0, nod);
        // The hair behind, the ears, the head, the hair in front.
        circles(context, [
            [0, -96, 86],
            [-62, -52, 26],
            [62, -52, 26],
        ]);
        context.fillStyle = darker(hair, 0.18);
        context.fill();
        circles(context, [
            [-76, -80, 17],
            [76, -80, 17],
            [0, -84, 75],
        ]);
        context.fillStyle = skin;
        context.fill();
        context.beginPath();
        context.moveTo(-80, -86);
        context.bezierCurveTo(-88, -190, 88, -190, 80, -86);
        context.bezierCurveTo(66, -128, 30, -136, 2, -128);
        context.bezierCurveTo(-30, -122, -62, -124, -80, -86);
        context.fillStyle = hair;
        context.fill();
        cheeks(context, 0, -78, 40);
        face(context, 0, -84, 40, { mood, look, shut });
        context.restore();
    }
}
