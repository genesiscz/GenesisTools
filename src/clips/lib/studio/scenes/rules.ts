/** The rules of a picture that code can check. */
export const RULES = {
    labelSec: 1.2,
    labelsAtOnce: 3,
    stillSec: 2.5,
    /** For so long something may pass through a place where it should not stay. */
    passSec: 0.45,
} as const;
