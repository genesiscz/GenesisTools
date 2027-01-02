import type { FrameFormat } from "./types";

export const ORDER = 20;

/** The bottom fifth and the right edge stay free: there a short's player writes its own title and buttons. */
export const ROW: FrameFormat = {
    id: "9x16",
    title: "Upright",
    aspect: "9:16",
    full: { width: 1080, height: 1920 },
    draft: { width: 540, height: 960 },
    fps: 30,
    safe: { x: 0.05, y: 0.08, width: 0.83, height: 0.72 },
    noteAt: { x: 0.07, y: 0.73, align: "left" },
};
