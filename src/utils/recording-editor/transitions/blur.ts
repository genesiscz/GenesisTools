import type { TransitionRow } from "./types";

export const ORDER = 40;

export const ROW: TransitionRow = {
    id: "blur",
    title: "Blur wipe",
    about: "A soft edge wipes from left to right while both sides go out of focus.",
    look: {
        ms: 300,
        ease: "smooth",
        out: { blur: [0, 0.018, 0] },
        in: { blur: [0, 0.018, 0], wipe: { edge: "left", soft: 0.2 } },
    },
};
