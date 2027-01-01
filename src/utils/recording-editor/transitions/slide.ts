import type { TransitionRow } from "./types";

export const ORDER = 70;

export const ROW: TransitionRow = {
    id: "slide",
    title: "Slide",
    about: "The next piece slides in from the right while the leaving one drifts and dims.",
    look: {
        ms: 550,
        ease: "smooth",
        out: { shiftX: [0, -0.28], opacity: [1, 0.5] },
        in: { shiftX: [1, 0] },
    },
};
