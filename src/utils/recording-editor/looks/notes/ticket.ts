import type { LookRow } from "../row";

export const ORDER = 70;

/** A ticket stuck on the picture: it opens from its red stub and the letters drop onto the paper. */
export const ROW: LookRow = {
    id: "ticket",
    title: "Ticket",
    group: "playful",
    about: "A torn paper ticket, a little askew, with a red stub and typewriter letters.",
    uses: ["note"],
    look: {
        type: { font: "courier-prime", weight: 700, case: "upper", line: 1.12 },
        fill: { color: "#241B12" },
        rows: [{}, { size: 0.6, fill: { color: "#7A3F2A" } }],
        box: {
            around: "text",
            shape: "paper",
            color: "#F4E9CF",
            padX: 0.6,
            padY: 0.34,
            bar: { side: "left", color: "#D9432F", width: 0.5 },
            come: { how: "wipe", ms: 420, leadMs: 160 },
            leave: { how: "fade", ms: 240 },
        },
        card: { words: 0, letters: 0, lines: 0, turn: -3.5 },
        come: { how: "drop", by: "line", ms: 340, gapMs: 90 },
        leave: { how: "slide", ms: 220 },
    },
};
