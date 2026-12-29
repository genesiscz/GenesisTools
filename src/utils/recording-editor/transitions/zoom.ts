import type { TransitionRow } from "./types";

export const ORDER = 30;

export const ROW: TransitionRow = {
    id: "zoom",
    title: "Zoom",
    about: "The leaving piece rushes at you while the next one settles into place.",
    look: { ms: 300, ease: "smooth", out: { scale: [1, 1.6] }, in: { scale: [1.4, 1], opacity: [0, 1] } },
};
