import type { TransitionRow } from "./types";

export const ORDER = 80;

export const ROW: TransitionRow = {
    id: "whip",
    title: "Whip",
    about: "A fast pan to the right with a motion smear, like a camera turning.",
    look: {
        ms: 420,
        ease: "snap",
        out: { shiftX: [0, -1], blur: [0, 0.07, 0] },
        in: { shiftX: [1, 0], blur: [0, 0.07, 0] },
    },
};
