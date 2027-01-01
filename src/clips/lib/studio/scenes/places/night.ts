import type { SKRSContext2D } from "@napi-rs/canvas";
import { chance } from "../../paint/motion";
import type { Box } from "../brush";

/** Stars that twinkle, above a height. */
export function stars(
    context: SKRSContext2D,
    box: Box,
    at: number,
    { count, foot }: { count: number; foot: number }
): void {
    context.fillStyle = "#ffffff";

    for (let star = 0; star < count; star++) {
        const x = box.left + chance(star * 1.9) * (box.right - box.left);
        const y = box.top + chance(star * 2.7 + 3) ** 1.2 * (foot - box.top);
        const size = 2 + 4.5 * chance(star + 77) ** 4;
        context.globalAlpha = 0.35 + 0.6 * Math.abs(Math.sin(at * (0.6 + chance(star)) + star));
        context.beginPath();
        context.arc(x, y, size, 0, 7);
        context.fill();
    }

    context.globalAlpha = 1;
}
