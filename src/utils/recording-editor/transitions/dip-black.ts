import type { TransitionRow } from "./types";

export const ORDER = 50;

export const ROW: TransitionRow = {
    id: "dip-black",
    title: "Dip to black",
    about: "The piece leaves into black and the next one comes out of it.",
    look: {
        ms: 700,
        ease: "smooth",
        out: { opacity: [1, 0], scale: [1, 1.04] },
        in: { opacity: [0, 1], scale: [1.04, 1] },
        through: { color: "#000000", holdMs: 80 },
    },
};
