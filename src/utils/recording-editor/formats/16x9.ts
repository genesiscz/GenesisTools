import type { FrameFormat } from "./types";

export const ORDER = 10;

export const ROW: FrameFormat = {
    id: "16x9",
    title: "Wide",
    aspect: "16:9",
    full: { width: 1920, height: 1080 },
    draft: { width: 960, height: 540 },
    fps: 30,
    safe: { x: 0.05, y: 0.05, width: 0.9, height: 0.9 },
    noteAt: { x: 0.06, y: 0.82, align: "left" },
};
