import type { SKRSContext2D } from "@napi-rs/canvas";
import { face } from "../../paint/figures";
import { Actor, cheeks, faceBox, type Pose } from "../actor";
import { dotted, sprite } from "../brush";

const block = () =>
    sprite("ice", { width: 520, height: 520 }, (context, canvas) => {
        context.translate(260, 260);
        context.scale(2, 2);
        const down = context.createLinearGradient(-90, -110, 90, 110);
        down.addColorStop(0, "#f2fcff");
        down.addColorStop(0.5, "#b9ecff");
        down.addColorStop(1, "#7cc9f2");
        context.beginPath();
        context.roundRect(-104, -104, 208, 208, 34);
        context.fillStyle = down;
        context.fill();
        dotted(canvas, "#5fb2e6", (x, y) => Math.max(0, x + y - 1.15) * 0.9);
        context.globalCompositeOperation = "source-atop";
        context.strokeStyle = "#ffffff";
        context.lineWidth = 12;
        context.beginPath();
        context.roundRect(-92, -92, 184, 184, 26);
        context.stroke();
        context.fillStyle = "#ffffffc0";
        context.beginPath();
        context.moveTo(-104, -30);
        context.lineTo(-30, -104);
        context.lineTo(6, -104);
        context.lineTo(-104, 6);
        context.closePath();
        context.fill();
        context.fillStyle = "#ffffff70";

        for (const [x, y, radius] of [
            [58, 62, 11],
            [74, 34, 6],
            [-60, 70, 8],
        ] as const) {
            context.beginPath();
            context.arc(x, y, radius, 0, 7);
            context.fill();
        }
    });

export class Ice extends Actor {
    readonly id = "ice";
    readonly about = "a block of ice with a face; it can melt to a puddle";
    readonly body = { left: -118, right: 118, top: -108, bottom: 108 };
    readonly face = faceBox(0, 0, 50);
    override readonly plays = 1.2;

    paint(context: SKRSContext2D, { at, mood, look, shut, melt }: Pose): void {
        // What melts away at the top lies around the foot.
        if (melt > 0) {
            context.fillStyle = "#6cc6f5";
            context.beginPath();
            context.ellipse(0, 104, 70 + 170 * melt, 10 + 18 * melt, 0, 0, 7);
            context.fill();
            context.fillStyle = "#c9f0ff";
            context.beginPath();
            context.ellipse(-30, 98, 30 + 60 * melt, 3 + 5 * melt, 0, 0, 7);
            context.fill();
        }

        const [wide, high] = [1 + 0.12 * melt, 1 - 0.78 * melt];
        context.save();
        context.translate(0, 104);
        context.scale(wide, high);
        context.drawImage(block(), -130, -234, 260, 260);
        context.restore();
        const y = 104 - 104 * high;
        context.fillStyle = "#6cc6f5";
        context.beginPath();

        for (const side of melt > 0.02 && melt < 0.9 ? [-88, 70, 96] : []) {
            const share = (at * 0.9 + side) % 1;
            context.moveTo(side + 8, y + 90 * high * share);
            context.arc(side, y + 90 * high * share, 8, 0, 7);
        }

        context.fill();
        cheeks(context, 0, y, 50 * (0.6 + 0.4 * high));
        face(context, 0, y, 50 * (0.6 + 0.4 * high), { mood, look, shut });
    }
}
