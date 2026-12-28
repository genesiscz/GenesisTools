import type { LookRow } from "../row";

export const ORDER = 80;

/** A note written by hand: the letters come one by one and a stroke runs under the name. */
export const ROW: LookRow = {
    id: "handwritten",
    title: "Handwritten",
    group: "playful",
    about: "Handwriting that writes itself, with a yellow stroke of the pen under the name.",
    uses: ["note"],
    look: {
        type: { font: "caveat-brush", weight: 400, size: 1.45, line: 1.16 },
        rows: [{}, { size: 0.66, box: { color: "#000000", opacity: 0 } }],
        // A hair of dark around the letters and a wide shade keep the pen readable on snow and sky.
        outline: [{ color: "#14161C", width: 0.06 }],
        shadow: { opacity: 0.75, y: 0.05, blur: 0.2 },
        glow: { color: "#000000", size: 0.45, strength: 0.55 },
        box: {
            around: "line",
            shape: "underline",
            color: "#FFD23F",
            padX: 0.1,
            padY: 0.02,
            come: { how: "wipe", ms: 520, leadMs: 0 },
            leave: { how: "wipe", ms: 320 },
        },
        card: { words: 0, letters: 0, lines: 0 },
        come: { how: "type", by: "letter", ms: 90, gapMs: 38 },
        leave: { how: "fade", ms: 240 },
    },
};
