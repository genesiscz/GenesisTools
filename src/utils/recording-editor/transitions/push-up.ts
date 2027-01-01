import type { TransitionRow } from "./types";

export const ORDER = 90;

/** Both sides run the same way, so they read as one strip of film; fits an upright movie best. */
export const ROW: TransitionRow = {
    id: "push-up",
    title: "Push up",
    about: "The next piece pushes the leaving one up and out, like a swipe to the next video.",
    look: {
        ms: 420,
        ease: "snap",
        out: { shiftY: [0, -1], blur: [0, 0.045, 0] },
        in: { shiftY: [1, 0], blur: [0, 0.045, 0] },
    },
};
