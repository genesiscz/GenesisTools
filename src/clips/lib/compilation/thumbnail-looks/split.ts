import { cover, fitted, frameLine, heads, words } from "./parts";
import type { ThumbnailLook } from "./types";

/** The still, dark on the left under fat words, the head on the right. */
export const split: ThumbnailLook = {
    id: "split",
    title: "Words left",
    color: "#FFD23F",
    draw(context, { frame, heads: pictures, words: text, color, width, height }) {
        cover(context, frame, { x: 0, y: 0, width, height });
        const dark = context.createLinearGradient(0, 0, width * 0.72, 0);
        dark.addColorStop(0, "rgba(10,10,18,0.88)");
        dark.addColorStop(1, "rgba(10,10,18,0)");
        context.fillStyle = dark;
        context.fillRect(0, 0, width, height);
        const left = width * 0.06;
        const fit = fitted(context, text, width * (pictures.length > 0 ? 0.54 : 0.82), height * 0.68);
        const top = (height - fit.tall) / 2;
        context.fillStyle = color;
        context.fillRect(left, top - height * 0.06, width * 0.16, height * 0.028);
        words(context, fit, { x: left, top, align: "left" });
        heads(context, pictures, { left: width * 0.58, right: width * 0.99, floor: height, most: width * 0.4 });
        frameLine(context, color, width, height);
    },
};
