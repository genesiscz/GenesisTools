import type { TransitionRow } from "./types";

export const ORDER = 120;

/** A move with a tilt: it is wilder than a slide and has no colour between. */
export const ROW: TransitionRow = {
    id: "swing",
    title: "Swing",
    about: "The piece swings out to the left and the next one swings in behind it, like two cards on a pin.",
    look: {
        ms: 520,
        ease: "snap",
        out: { shiftX: [0, -1], turn: [0, -26], blur: [0, 0.01, 0] },
        in: { shiftX: [1, 0], turn: [26, 0], blur: [0, 0.01, 0] },
    },
};
