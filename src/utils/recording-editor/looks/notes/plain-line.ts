import type { LookRow } from "../row";

export const ORDER = 30;

/** No plate: the line grows, and the name rises over it. */
export const ROW: LookRow = {
    id: "plain-line",
    title: "Name and line",
    group: "calm",
    about: "A fat white name with a soft shadow, and a thin line that grows under it.",
    uses: ["note"],
    look: {
        type: { font: "montserrat", weight: 900, line: 1.36 },
        rows: [{}, { size: 0.58, font: "poppins", weight: 600 }],
        // A soft shadow alone is lost on snow or a bright sky, so a hair of dark and a wide shade help it there.
        outline: [{ color: "#15171D", width: 0.03 }],
        shadow: { opacity: 0.9, y: 0.04, blur: 0.28 },
        glow: { color: "#000000", size: 0.5, strength: 0.75 },
        box: {
            around: "text",
            shape: "square",
            color: "#000000",
            opacity: 0,
            padX: 0,
            padY: 0.24,
            bar: { side: "bottom", color: "#FFFFFF", width: 0.08 },
            come: { how: "wipe", ms: 460, leadMs: 160 },
            leave: { how: "wipe", ms: 340 },
        },
        card: { words: 0, letters: 0, lines: 0 },
        come: { how: "rise", by: "line", ms: 380, gapMs: 90 },
        leave: { how: "rise", ms: 220 },
    },
};
