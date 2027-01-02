import { rangeOfShare } from "../../../stats/hits";
import type { Tested } from "./lean";

/** A moment whose truth somebody knows from outside the movie. */
export interface Known {
    /** One person in one sitting: his moments are not independent. */
    sitting: string;
    person: string;
    truth: "lie" | "true";
    /** What the meter shows, 0..100; null when it cannot say. */
    meter: number | null;
}

/** With fewer of each, a meter that is right 60 times of 100 cannot be told from a coin. */
export const LEAST_KNOWN = { lies: 40, truths: 40, people: 10 } as const;
/** More than this from one sitting would count one person many times. */
const MOST_OF_SITTING = 4;

/** The share on the right side, each side alone first: a set of truths alone would make every meter under 50 look good. */
export function rightShare(known: ReadonlyArray<Pick<Known, "truth" | "meter">>): number | null {
    const shareOf = (truth: Known["truth"]) => {
        const mine = known.filter((one) => one.truth === truth);
        const right = mine.filter(({ meter }) => (truth === "lie" ? (meter ?? 50) > 50 : (meter ?? 50) < 50)).length;
        return mine.length === 0 ? null : right / mine.length;
    };
    const lies = shareOf("lie");
    const truths = shareOf("true");
    return lies === null || truths === null ? null : (lies + truths) / 2;
}

/** How often the meter stood on the right side. Its range counts people: ten moments of one person are alike. */
export function testOf(known: readonly Known[]): Tested {
    const taken = new Map<string, number>();
    const used = known.filter(({ meter, sitting }) => {
        const count = taken.get(sitting) ?? 0;

        if (meter === null || count >= MOST_OF_SITTING) {
            return false;
        }

        taken.set(sitting, count + 1);
        return true;
    });
    const countOf = (truth: Known["truth"]) => used.filter((one) => one.truth === truth).length;
    const people = new Set(used.map(({ person }) => person)).size;
    const value = rightShare(used);

    if (
        value === null ||
        countOf("lie") < LEAST_KNOWN.lies ||
        countOf("true") < LEAST_KNOWN.truths ||
        people < LEAST_KNOWN.people
    ) {
        return { moments: used.length, people, hitRate: null };
    }

    const range = rangeOfShare(used, { share: value, groupOf: ({ person }) => person, measure: rightShare });
    return { moments: used.length, people, hitRate: { value, ...range } };
}
