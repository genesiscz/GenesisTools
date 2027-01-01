import type { TransitionRow } from "./types";

export const ORDER = 20;

export const ROW: TransitionRow = {
    id: "crossfade",
    title: "Crossfade",
    about: "The next piece fades in over the one that leaves.",
    look: { ms: 300, ease: "smooth", out: {}, in: { opacity: [0, 1] } },
};
