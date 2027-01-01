import type { LookRow } from "../row";

export const ORDER = 20;

/** Two strips that stand on each other: each opens from the left, and its letters follow. */
export const ROW: LookRow = {
    id: "strip",
    title: "Name strip",
    group: "news",
    about: "A name on a block of colour, and dark letters on a white strip under it.",
    uses: ["note"],
    look: {
        type: { font: "montserrat", weight: 900, case: "upper", line: 0.7 },
        fill: { color: "#14161C" },
        rows: [
            { box: { color: "#FFC928" } },
            { size: 0.58, font: "poppins", weight: 600, case: "typed", box: { color: "#FFFFFF" } },
        ],
        box: {
            around: "line",
            shape: "square",
            color: "#FFFFFF",
            padX: 0.36,
            padY: 0.24,
            come: { how: "wipe", ms: 380, leadMs: 140 },
            leave: { how: "wipe", ms: 300 },
        },
        card: { words: 0, letters: 0, lines: 0 },
        come: { how: "slide", by: "line", ms: 340, gapMs: 110 },
        leave: { how: "slide", ms: 200 },
    },
};
