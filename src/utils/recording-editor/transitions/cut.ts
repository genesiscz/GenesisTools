import type { TransitionRow } from "./types";

export const ORDER = 10;

export const ROW: TransitionRow = {
    id: "cut",
    title: "Cut",
    about: "No transition: the next piece starts at once.",
    look: { ms: 0, ease: "linear", out: {}, in: {} },
};
