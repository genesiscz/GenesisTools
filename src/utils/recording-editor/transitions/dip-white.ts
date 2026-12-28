import type { TransitionRow } from "./types";

export const ORDER = 60;

export const ROW: TransitionRow = {
    id: "dip-white",
    title: "Flash white",
    about: "A short white flash between two pieces.",
    look: {
        ms: 450,
        ease: "smooth",
        out: { opacity: [1, 0], scale: [1, 1.08] },
        in: { opacity: [0, 1], scale: [1.08, 1] },
        through: { color: "#FFFFFF", holdMs: 40 },
    },
};
