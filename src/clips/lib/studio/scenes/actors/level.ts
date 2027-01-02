import type { SKRSContext2D } from "@napi-rs/canvas";
import { blend, darker } from "../../paint/colors";
import { chance } from "../../paint/motion";
import { Actor, COLORS, type Pose, TINTS } from "../actor";
import { sprite } from "../brush";

const HALF = 1500;
const DEEP = 2600;

const top = (x: number) => 14 * Math.sin(x / 130) + 7 * Math.sin(x / 47 + 1);

/** A layer over everything, from its height down: salt over a land, snow, a flood. It covers whoever stands behind it. */
export class Level extends Actor {
    readonly id = "level";
    readonly about =
        "a layer that lies over the whole land up to its spot: salt (own color), snow (white), water (blue). 'rise' with `to` lets it grow up to another spot. It hides whoever stands before it in the list";
    readonly body = { left: -HALF, right: HALF, top: -20, bottom: DEEP };
    readonly face = null;
    override readonly hasFeet = false;
    override readonly colors = COLORS.filter((color) => color !== "rainbow");

    paint(context: SKRSContext2D, { at, color, time }: Pose): void {
        const plain = color === "own" || color === "rainbow" ? "#f4f7ff" : TINTS[color];
        const tint =
            time === "day" ? plain : time === "sunset" ? blend(plain, "#ff9f8a", 0.2) : blend(plain, "#1c2a66", 0.45);
        const shade = blend(tint, "#5b6fb8", 0.24);
        const wave = color === "blue" ? 10 * Math.sin(at * 2) : 0;
        context.beginPath();
        context.moveTo(-HALF, DEEP);

        for (let x = -HALF; x <= HALF; x += 25) {
            context.lineTo(x, top(x + wave * 6));
        }

        context.lineTo(HALF, DEEP);
        // One still sees what is buried in it.
        context.globalAlpha = 0.8;
        context.fillStyle = tint;
        context.fill();
        context.globalAlpha = 1;
        // Bands and grains give the wall its height.
        const grains = sprite(`level/${shade}`, { width: 1000, height: 1000 }, (inner) => {
            for (let grain = 0; grain < 300; grain++) {
                const size = 9 + 26 * chance(grain) ** 3;
                inner.save();
                inner.translate(chance(grain + 500) * 970, 40 + chance(grain + 900) * 940);
                inner.rotate(chance(grain + 70) * 1.5);
                inner.globalAlpha = 0.35 + 0.65 * chance(grain + 30);
                inner.fillStyle = chance(grain + 11) > 0.35 ? shade : darker(tint, 0.1);
                inner.fillRect(-size / 2, -size / 2, size, size);
                inner.restore();
            }
        });

        for (let column = -1000; column < 1000; column += 1000) {
            for (const row of [0, 1000]) {
                context.drawImage(grains, column, row);
            }
        }

        context.beginPath();

        for (let x = -HALF; x <= HALF; x += 25) {
            context.lineTo(x, top(x + wave * 6) + 5);
        }

        context.strokeStyle = tint;
        context.lineWidth = 54;
        context.stroke();
        context.strokeStyle = "#ffffff";
        context.lineWidth = 18;
        context.stroke();
    }
}
