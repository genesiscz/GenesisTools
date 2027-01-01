import type { SKRSContext2D } from "@napi-rs/canvas";
import { chance, clamp01 } from "../../paint/motion";
import { Actor, type Pose } from "../actor";

const HALF = 150;
const TOP = -230;
const FOOT = 230;
const WATER = -160;

/** A jar with water. Its `amount` is a share in percent, drawn as a white layer on its ground that is as high as it is true. */
export class Glass extends Actor {
    readonly id = "glass";
    readonly about =
        "a jar full of water. With `amount` (percent) a white layer of salt or another thing lies on its ground, exactly that share of its height; act 'grow' lets it build up";
    readonly body = { left: -170, right: 170, top: TOP - 10, bottom: FOOT + 12 };
    readonly face = null;
    override readonly amountIs = "a share in percent";

    paint(context: SKRSContext2D, { at, amount, grown }: Pose): void {
        context.beginPath();
        context.roundRect(-HALF - 14, TOP, 2 * HALF + 28, FOOT - TOP + 12, [20, 20, 54, 54]);
        context.fillStyle = "#ffffff30";
        context.fill();
        const line = (x: number) => WATER + 5 * Math.sin(x / 34 + at * 2.6);
        context.save();
        context.beginPath();
        context.roundRect(-HALF, TOP, 2 * HALF, FOOT - TOP, [6, 6, 42, 42]);
        context.clip();
        const down = context.createLinearGradient(0, WATER, 0, FOOT);
        down.addColorStop(0, "#5fd4f5");
        down.addColorStop(1, "#1f8fe0");
        context.fillStyle = down;
        context.beginPath();
        context.moveTo(-HALF, FOOT);

        for (let x = -HALF; x <= HALF; x += 10) {
            context.lineTo(x, line(x));
        }

        context.lineTo(HALF, FOOT);
        context.fill();

        if (amount) {
            const share = clamp01(amount / 100);
            const high = (FOOT - WATER) * share * grown;
            context.fillStyle = "#ffffff";
            context.fillRect(-HALF, FOOT - high, 2 * HALF, high);

            // Grains that still sink while the layer grows.
            for (let grain = 0; grain < (grown < 1 ? 34 : 0); grain++) {
                const fall = (at * (0.5 + 0.5 * chance(grain)) + chance(grain + 9)) % 1;
                context.fillRect(
                    -HALF + 20 + chance(grain + 40) * (2 * HALF - 40),
                    WATER + 20 + fall * (FOOT - WATER - 20),
                    8,
                    8
                );
            }
        }

        context.restore();

        if (amount && grown > 0.05) {
            // A clamp beside the jar shows which layer is meant, because a true small share is a thin one.
            const high = Math.max(14, (FOOT - WATER) * clamp01(amount / 100) * grown);
            context.strokeStyle = "#ffc93c";
            context.lineWidth = 12;
            context.lineCap = "round";
            context.lineJoin = "round";
            context.beginPath();
            context.moveTo(HALF + 26, FOOT);
            context.lineTo(HALF + 50, FOOT);
            context.lineTo(HALF + 50, FOOT - high);
            context.lineTo(HALF + 26, FOOT - high);
            context.moveTo(HALF + 50, FOOT - high / 2);
            context.lineTo(HALF + 84, FOOT - high / 2);
            context.stroke();
        }

        context.strokeStyle = "#ffffff";
        context.lineWidth = 12;
        context.lineJoin = "round";
        context.beginPath();
        context.roundRect(-HALF - 8, TOP, 2 * HALF + 16, FOOT - TOP + 8, [16, 16, 50, 50]);
        context.stroke();
        context.strokeStyle = "#ffffffa0";
        context.lineWidth = 16;
        context.lineCap = "round";
        context.beginPath();
        context.moveTo(-HALF + 30, -110);
        context.lineTo(-HALF + 30, 90);
        context.moveTo(-HALF + 30, 126);
        context.lineTo(-HALF + 30, 140);
        context.stroke();
    }
}
