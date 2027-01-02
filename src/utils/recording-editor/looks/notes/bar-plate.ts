import type { LookRow } from "../row";

export const ORDER = 10;

/** The bar stands there first, the plate opens from it, and the lines rise into the plate. */
export const ROW: LookRow = {
    id: "bar-plate",
    title: "Bar and plate",
    group: "news",
    about: "A name in fat capitals and a smaller line on a dark plate with a yellow bar.",
    uses: ["note"],
    look: {
        type: { font: "montserrat", weight: 900, case: "upper", line: 1.36 },
        rows: [{}, { size: 0.6, font: "poppins", weight: 600, case: "typed", fill: { color: "#E9EAEE" } }],
        box: {
            around: "text",
            shape: "round",
            color: "#0B0C10",
            // The picture is mixed in linear light, where this looks like 70 % of black over white.
            opacity: 0.94,
            padX: 0.44,
            padY: 0.36,
            radius: 0.18,
            bar: { side: "left", color: "#F7C531", width: 0.15 },
            come: { how: "wipe", ms: 460, leadMs: 150 },
            leave: { how: "wipe", ms: 340 },
        },
        card: { words: 0, letters: 0, lines: 0 },
        come: { how: "rise", by: "line", ms: 380, gapMs: 90 },
        leave: { how: "rise", ms: 220 },
    },
};
