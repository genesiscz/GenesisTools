import type { FrameFormat } from "./types";

export const ORDER = 30;

export const ROW: FrameFormat = {
    id: "1x1",
    title: "Square",
    aspect: "1:1",
    full: { width: 1080, height: 1080 },
    draft: { width: 540, height: 540 },
    fps: 30,
    safe: { x: 0.06, y: 0.06, width: 0.88, height: 0.88 },
    noteAt: { x: 0.07, y: 0.82, align: "left" },
};
