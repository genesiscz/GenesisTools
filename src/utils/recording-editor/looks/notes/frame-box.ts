import type { LookRow } from "../row";

export const ORDER = 60;

/** An evening card: a gold line grows from the middle, the box opens under it, the lines fade in. */
export const ROW: LookRow = {
    id: "frame-box",
    title: "Framed card",
    group: "cinema",
    about: "A name in a serif and a spaced line in a dark box with thin lines around them.",
    uses: ["note"],
    look: {
        type: { font: "dm-serif-display", weight: 400, line: 1.34 },
        fill: { color: "#F8F4EA" },
        rows: [
            {},
            { size: 0.42, font: "montserrat", weight: 900, case: "upper", fill: { color: "#E7C77A" }, opacity: 0.95 },
        ],
        box: {
            around: "text",
            shape: "square",
            color: "#0D0F14",
            opacity: 0.93,
            padX: 0.55,
            padY: 0.34,
            edge: { color: "#E7C77A", width: 0.035 },
            bar: { side: "top", color: "#E7C77A", width: 0.09, inset: 0.3 },
            come: { how: "grow", ms: 560, barMs: 220, leadMs: 260 },
            leave: { how: "fade", ms: 300 },
        },
        card: { words: 0, letters: 0, lines: 0 },
        come: { how: "fade", by: "line", ms: 420, gapMs: 140 },
        leave: { how: "fade", ms: 260 },
    },
};
