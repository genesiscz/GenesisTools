import type { LookRow } from "../row";

export const ORDER = 50;

/** Two loud colours that stack: each plate opens from the left with its own words. */
export const ROW: LookRow = {
    id: "duo-plates",
    title: "Two plates",
    group: "loud",
    about: "A tall name on a crimson plate and a smaller line on an indigo one.",
    uses: ["note"],
    look: {
        type: { font: "anton", weight: 400, case: "upper", line: 1.1, spacing: 0.015 },
        rows: [
            { box: { color: "#D61F47", to: "#B30F3C", angle: 90 } },
            { size: 0.56, font: "barlow-condensed", weight: 700, box: { color: "#2A2C7C" } },
        ],
        box: {
            around: "line",
            shape: "round",
            radius: 0.1,
            color: "#2A2C7C",
            padX: 0.4,
            padY: 0.14,
            come: { how: "wipe", ms: 360, leadMs: 150 },
            leave: { how: "wipe", ms: 300 },
        },
        card: { words: 0, letters: 0, lines: 0 },
        come: { how: "rise", by: "line", ms: 340, gapMs: 120 },
        leave: { how: "fade", ms: 180 },
    },
};
