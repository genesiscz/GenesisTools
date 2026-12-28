import type { LookRow } from "../row";

export const ORDER = 40;

/** Two pills that pop in one after the other, each as wide as its words. */
export const ROW: LookRow = {
    id: "pill-tag",
    title: "Pill tags",
    group: "playful",
    about: "A name on a dark pill and a smaller line on a yellow one under it.",
    uses: ["note"],
    look: {
        type: { font: "poppins", weight: 600, line: 0.98 },
        rows: [
            { font: "montserrat", weight: 900, box: { color: "#12131A" } },
            { size: 0.56, fill: { color: "#15161C" }, box: { color: "#B8F25B" } },
        ],
        box: {
            around: "line",
            shape: "pill",
            color: "#12131A",
            padX: 0.55,
            padY: 0.2,
            come: { how: "grow", ms: 360, leadMs: 120 },
            leave: { how: "grow", ms: 280 },
        },
        shadow: { opacity: 0.35, y: 0.06, blur: 0.18 },
        card: { words: 0, letters: 0, lines: 0 },
        come: { how: "pop", by: "line", ms: 320, gapMs: 100, spring: 0.35 },
        leave: { how: "pop", ms: 200 },
    },
};
