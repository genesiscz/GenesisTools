import type { TransitionRow } from "./types";

export const ORDER = 130;

/** A card laid on a card. */
export const ROW: TransitionRow = {
    id: "stack",
    title: "Stack",
    about: "The next piece slides up over the leaving one, which drifts up and dims.",
    look: {
        ms: 600,
        ease: "snap",
        out: { shiftY: [0, -0.22], opacity: [1, 0.25] },
        in: { shiftY: [1, 0] },
    },
};
