import type { TransitionRow } from "./types";

export const ORDER = 100;

/** One turn that goes through both sides. */
export const ROW: TransitionRow = {
    id: "spin",
    title: "Spin",
    about: "The picture turns away and the next one turns in from the other side.",
    look: {
        ms: 560,
        ease: "snap",
        out: { turn: [0, 45], scale: [1, 1.4], blur: [0, 0.006, 0], opacity: [1, 0] },
        in: { turn: [-45, 0], scale: [1.4, 1], blur: [0, 0.006, 0], opacity: [0, 1] },
    },
};
