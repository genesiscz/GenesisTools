import type { SKRSContext2D } from "@napi-rs/canvas";
import { chance } from "../../paint/motion";
import { Actor, type Pose } from "../actor";
import { sprite } from "../brush";

const WIDE = 300;
const TALL = 1200;
export const USUAL_FLOORS = 40;

/** Every floor is one row of windows, so whoever counts them gets the number that is said. */
const facade = (floors: number, isNight: boolean) =>
    sprite(`tower/${floors}/${isNight}`, { width: WIDE + 40, height: TALL + 60 }, (context) => {
        context.translate(20, 60);
        const [wall, side, dark, lit] = isNight
            ? ["#4a4f8f", "#3a3e78", "#2a2d5e", "#ffd86b"]
            : ["#ff8f6b", "#e0704f", "#8a3f4a", "#ffe9c2"];
        context.fillStyle = side ?? "";
        context.fillRect(WIDE / 2 - 5, -56, 10, 56);
        context.fillRect(40, -18, WIDE - 80, 18);
        context.fillStyle = wall ?? "";
        context.fillRect(0, 0, WIDE, TALL);
        context.fillStyle = side ?? "";
        context.fillRect(WIDE - 58, 0, 58, TALL);
        const floor = (TALL - 40) / floors;

        for (let row = 0; row < floors; row++) {
            for (let column = 0; column < 7; column++) {
                context.fillStyle = chance(row * 7 + column) < (isNight ? 0.55 : 0.72) ? (lit ?? "") : (dark ?? "");
                context.fillRect(18 + column * 39, 14 + row * floor, 27, floor * 0.6);
            }
        }

        context.fillStyle = dark ?? "";
        context.fillRect(WIDE / 2 - 30, TALL - 24, 60, 24);
    });

export class Tower extends Actor {
    readonly id = "tower";
    readonly about =
        "a high building, for a height. Its `amount` is the number of its floors, and each floor is one row of windows";
    readonly body = { left: -WIDE / 2, right: WIDE / 2, top: -TALL / 2 - 60, bottom: TALL / 2 };
    readonly face = null;
    override readonly amountIs = "its floors";

    paint(context: SKRSContext2D, { time, amount }: Pose): void {
        const floors = Math.min(80, Math.max(3, Math.round(amount ?? USUAL_FLOORS)));
        context.drawImage(facade(floors, time === "night"), -WIDE / 2 - 20, -TALL / 2 - 60);
    }
}
