import { cover, fitted, frameLine, heads, INK, words } from "./parts";
import type { ThumbnailLook } from "./types";

/** The still, a slanted band of colour at the bottom with the words, the heads over it. */
export const banner: ThumbnailLook = {
    id: "banner",
    title: "Band below",
    color: "#FF86BB",
    draw(context, { frame, heads: pictures, words: text, color, width, height }) {
        cover(context, frame, { x: 0, y: 0, width, height });
        const top = height * 0.62;
        heads(context, pictures, {
            left: width * 0.62,
            right: width * 0.97,
            floor: top + height * 0.025,
            most: width * 0.3,
        });
        context.beginPath();
        context.moveTo(0, top + height * 0.05);
        context.lineTo(width, top - height * 0.03);
        context.lineTo(width, height);
        context.lineTo(0, height);
        context.closePath();
        context.fillStyle = color;
        context.fill();
        context.lineWidth = height * 0.012;
        context.strokeStyle = INK;
        context.stroke();
        const fit = fitted(context, text, width * 0.9, height * 0.29);
        words(context, fit, {
            x: width / 2,
            top: top + (height - top - fit.tall) / 2 + height * 0.02,
            align: "center",
        });
        frameLine(context, color, width, height);
    },
};
