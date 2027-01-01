import type { PictureTrack } from "./picture-track";
import { clamp, round } from "./series";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

/** "DNEŠNÍ SUBGOAL: 66 / 100", "Sub goal 12/50", "CÍL: 40/60": the goal that most streams show all evening. */
// An English "goal" ends its word: a line with a viewer called "Goalie" is no goal.
const GOAL = /(goals?(?!\p{L})|(?<!\p{L})c[ií]l(?:e|i|u|ů|em)?(?!\p{L})|subs?\b|sub[ -]?go(?!\p{L}))/iu;
const VALUE = /(\d{1,6})\s*[/|]\s*(\d{1,6})/;
/** One or two new subs come all the time; five at once are a gift. */
const LEAST_GIFT = 5;
const LARGE_GIFT = 25;
/** Between two readings that are further apart than this nobody knows when it jumped. */
const LONGEST_SEC = 45;
/** A goal does not go down, except when a new one starts; a lower number in this time is misread. */
const HOLDS_SEC = 600;

interface Reading {
    atSec: number;
    value: number;
    /** The number behind the slash. */
    goal: number;
}

/** The goal in the order of time, without readings that the ones around them contradict: 77, 770, 77 or 78, 8, 78. */
export function goalReadings(picture: PictureTrack): Reading[] {
    const read = picture.frames.flatMap(({ atSec, words }) => {
        const line = words?.find(({ text }) => GOAL.test(text) && VALUE.test(text));
        const [, value, goal] = VALUE.exec(line?.text ?? "") ?? [];
        return value && goal ? [{ atSec, value: Number(value), goal: Number(goal) }] : [];
    });
    return read.filter(({ value }, i) => {
        const before = read[i - 1]?.value;
        const after = read[i + 1]?.value;
        const isLone = value !== before && value !== after;
        return !isLone || (before !== undefined && after !== undefined && value > before && value < after);
    });
}

/** The sub goal of the stream jumps: somebody gave a lot of subs at once, and he has to answer. */
export class SubGiftSignal extends ClipSignal {
    readonly id = "sub-gift";
    readonly title = "Large gifts of subs";
    readonly group = "game";
    readonly reason = "chat";
    readonly needs = ["screen"] as const;
    override readonly weight = 8;
    readonly words = {
        noun: "large gift of subs",
        phrase: "the sub goal jumps up",
        none: "the sub goal never jumps",
    };

    measure({ picture }: SignalInput): SignalSpan[] {
        const readings = picture ? goalReadings(picture) : [];
        /** For each goal: the reading with which its count began again. */
        const since = new Map<number, number>();
        return readings.flatMap(({ atSec, value, goal }, i) => {
            const before = readings[i - 1];

            // Another goal with a lower number, read twice, is a new count. One misread goal is not.
            if (before && goal !== before.goal && value < before.value && readings[i + 1]?.goal === goal) {
                since.set(goal, i);
            }

            const held = readings.slice(since.get(goal) ?? 0, i).filter((item) => atSec - item.atSec <= HOLDS_SEC);
            const gift = value - Math.max(0, ...held.map((item) => item.value));
            const isKnown = before !== undefined && atSec - before.atSec <= LONGEST_SEC;
            return isKnown && held.length > 0 && gift >= LEAST_GIFT && value < 50 * (before.value + 10)
                ? [
                      {
                          fromSec: before.atSec,
                          toSec: atSec + 2,
                          peakSec: atSec,
                          score: round(clamp(0.3 + (0.7 * gift) / LARGE_GIFT)),
                          sure: 0.9,
                          say: `the sub goal jumps by ${gift}, from ${before.value} to ${value}`,
                      },
                  ]
                : [];
        });
    }
}
