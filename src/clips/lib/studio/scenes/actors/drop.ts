import type { SKRSContext2D } from "@napi-rs/canvas";
import { face } from "../../paint/figures";
import { Actor, cheeks, faceBox, type Pose } from "../actor";
import { dotted, sprite } from "../brush";
import { arms, legs } from "../limbs";

const RADIUS = 100;
const BODY = {
    shoulder: { x: 88, y: 20 },
    hip: { x: 34, y: 88, long: 44 },
    size: 1,
    color: "#1467b8",
    hand: "#8fdcff",
};

const ball = () =>
    sprite("drop", { width: 440, height: 440 }, (context, canvas) => {
        context.translate(220, 220);
        context.scale(2, 2);
        const body = context.createLinearGradient(0, -RADIUS, 0, RADIUS);
        body.addColorStop(0, "#8fe3ff");
        body.addColorStop(0.5, "#39b3f5");
        body.addColorStop(1, "#1a80dc");
        context.beginPath();
        context.arc(0, 0, RADIUS, 0, 7);
        context.fillStyle = body;
        context.fill();
        dotted(canvas, "#0f5fb8", (x, y) => Math.max(0, Math.hypot(x - 0.4, y - 0.34) - 0.36) * 2.2);
        // The light on the wet side, and what shines back from below.
        context.lineCap = "round";
        context.strokeStyle = "#ffffffe6";
        context.lineWidth = 13;
        context.beginPath();
        context.arc(0, 0, 77, 1.12 * Math.PI, 1.34 * Math.PI);
        context.stroke();
        context.beginPath();
        context.arc(-18, -76, 7, 0, 7);
        context.fillStyle = "#ffffffe6";
        context.fill();
        context.strokeStyle = "#a8ecff90";
        context.lineWidth = 9;
        context.beginPath();
        context.arc(0, 0, 84, 0.12 * Math.PI, 0.42 * Math.PI);
        context.stroke();
    });

export class Drop extends Actor {
    readonly id = "drop";
    readonly about = "a round drop of water with arms and legs";
    readonly body = { left: -104, right: 104, top: -104, bottom: 134 };
    readonly face = faceBox(0, -6, 48);
    override readonly plays = 1.3;

    paint(context: SKRSContext2D, pose: Pose): void {
        const { at, mood, look, shut, facing, walked, melt } = pose;

        if (melt < 0.5) {
            legs(context, BODY, walked ?? 0, walked !== null);
        }

        const wobble = 0.018 * Math.sin(at * 3.1);
        context.save();
        context.scale(1 + wobble, 1 - wobble);
        context.drawImage(ball(), -110, -110, 220, 220);
        context.restore();
        arms(context, BODY, { pose: pose.arms, at, side: facing });
        cheeks(context, 0, -2, 48);
        face(context, 0, -6, 48, { mood, look, shut });
    }
}
