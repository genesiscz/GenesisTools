import type { DrawnFrame } from "../../studio/drawing";
import { rays } from "../../studio/paint/ground";
import { cover, fitted, heads, INK, PAPER, words } from "./parts";
import type { ThumbnailLook } from "./types";

/** The words over a burst of one colour, the still as a tilted print under them, the heads beside it. */
export const burst: ThumbnailLook = {
    id: "burst",
    title: "Burst",
    color: "#66DDD0",
    draw(context, { frame, heads: pictures, words: text, color, width, height }) {
        const still: DrawnFrame = {
            ...{ at: 0, seconds: 1, width, height, colors: [color], language: "", sources: [] },
            picture: () => {
                throw new Error("A thumbnail has no found pictures");
            },
        };
        rays(context, still, { color, y: height * 0.62, count: 18, turns: 0 });
        const plate = { x: width * 0.05, y: height * 0.41, width: width * 0.56, height: height * 0.53 };
        context.save();
        context.translate(plate.x + plate.width / 2, plate.y + plate.height / 2);
        context.rotate(-0.035);
        context.translate(-(plate.x + plate.width / 2), -(plate.y + plate.height / 2));
        const edge = height * 0.022;
        context.fillStyle = INK;
        context.fillRect(plate.x - edge + 8, plate.y - edge + 12, plate.width + 2 * edge, plate.height + 2 * edge);
        context.fillStyle = PAPER;
        context.fillRect(plate.x - edge, plate.y - edge, plate.width + 2 * edge, plate.height + 2 * edge);
        cover(context, frame, plate);
        context.restore();
        heads(context, pictures, { left: width * 0.62, right: width, floor: height, most: width * 0.38 });
        const fit = fitted(context, text, width * 0.9, height * 0.3);
        words(context, fit, { x: width / 2, top: height * 0.05, align: "center" });
    },
};
