import type { TransitionRow } from "./types";

export const ORDER = 110;

/** A calm change: the edge is soft, and both pictures drift with it. */
export const ROW: TransitionRow = {
    id: "sweep",
    title: "Sweep down",
    about: "A soft edge runs down and the next piece settles into its place under it.",
    look: {
        ms: 600,
        ease: "smooth",
        out: { shiftY: [0, 0.12] },
        in: { shiftY: [-0.12, 0], scale: [1.06, 1], wipe: { edge: "top", soft: 0.1 } },
    },
};
