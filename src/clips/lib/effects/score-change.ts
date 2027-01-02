import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { defineFact, helped, type Moment, type Scene, signal } from "../conditions";
import type { Box, FactOf, FactsFile } from "../facts";
import { factsOf } from "../facts";
import { middleOf } from "../layout";
import { median } from "../motion";
import type { ValuesOf } from "../params";
import { nameMatcher } from "../viewer-names";
import { readable, spanOf, TEXT, writeText } from "./text-parts";

type Line = FactOf<"screen-text">;

/** A counter stays where it is, and its line is short. */
const SAME_PLACE = 0.025;
const MAX_CHARS = 28;
/** The reader of the screen misreads a digit now and then, so a value counts only when it was read more than once. */
const MIN_READINGS = 2;
/** 1020 for 1920: where only digits changed that look alike, the value needs more readings and may not come back. */
const LOOK_ALIKE = ["0689", "17", "27", "38", "56", "59"];
const MIN_READINGS_ALIKE = 4;
/** The new value has to follow the old one at once. After a hole nobody knows when it changed. */
const MAX_HOLE_SEC = 2.5;
/** More values than this in a clip is a clock, a timer or a list that scrolls. */
const MAX_VALUES = 5;
const SHOWN_SEC = 1.8;
const CLOCK = /\d\s*[:.]\s*\d{2}(?!\d)/u;
/** "1 030" and "1,881" are one number each. */
const NUMBER = /\d{1,3}(?:[ ,]\d{3})+(?!\d)|\d+/gu;
/** A goal: "112 / 100". The first number counts up, and the second one belongs to the label. */
const OF_GOAL = /^\s*\/\s*\d[\d ,]*$/u;

interface Reading {
    atSec: number;
    toSec: number;
    readings: number;
    box: Box;
    value: number;
    shown: string;
    /** The line without its number: what is counted. */
    label: string;
}

/** The one number of a short line, with the sign or the unit that stands at it: "×5", "315 Kč", "topD 30 €". */
export function readingOf({ atSec, toSec = atSec, readings = 1, box, text }: Line): Reading | undefined {
    const numbers = [...text.matchAll(NUMBER)];

    const [first] = numbers;

    if (!first || text.length > MAX_CHARS || CLOCK.test(text)) {
        return undefined;
    }

    const [digits] = first;
    const at = first.index;

    if (numbers.length > 1 && !OF_GOAL.test(text.slice(at + digits.length))) {
        return undefined;
    }

    const before = /[×x+$€-]$/iu.exec(text.slice(0, at))?.[0] ?? "";
    const after = /^\s?(?:Kč|CZK|€|EUR|\$|USD|%|HP|b\.)/iu.exec(text.slice(at + digits.length))?.[0] ?? "";
    const label = `${text.slice(0, at - before.length)} ${text.slice(at + digits.length + after.length)}`;
    return {
        atSec,
        toSec,
        readings,
        box,
        value: Number(digits.replace(/[\s,]/g, "")),
        shown: `${before}${digits}${after}`,
        label: label
            .replace(/[^\p{L}\p{N}\s]/gu, " ")
            .replace(/\s+/g, " ")
            .trim(),
    };
}

/** What was read at one place of the screen, in the order of time. */
function counters(facts: FactsFile): Reading[][] {
    const places: Reading[][] = [];

    for (const line of factsOf(facts, "screen-text").sort((a, b) => a.atSec - b.atSec)) {
        const reading = readingOf(line);

        if (!reading) {
            continue;
        }

        const here = middleOf(reading.box);
        const place = places.find(([first]) => {
            const there = middleOf(first.box);
            return first.label === reading.label && Math.hypot(here.x - there.x, here.y - there.y) < SAME_PLACE;
        });

        if (place) {
            place.push(reading);
        } else {
            places.push([reading]);
        }
    }

    return places;
}

interface Change {
    from: Reading;
    to: Reading;
}

function looksAlike(a: Reading, b: Reading): boolean {
    const [one, two] = [a, b].map(({ value }) => [...String(value)]);
    return (
        one.length === two.length &&
        one.every(
            (digit, at) => digit === two[at] || LOOK_ALIKE.some((set) => set.includes(digit) && set.includes(two[at]))
        )
    );
}

/** The moments where one value stood there and then another one, each read often enough to be sure. */
export function changesOf(readings: readonly Reading[]): Change[] {
    const values = readings.map((reading) => reading.value);

    if (new Set(values).size > MAX_VALUES) {
        return [];
    }

    const sure: Reading[] = [];

    for (const reading of readings.filter((item) => item.readings >= MIN_READINGS)) {
        const last = sure.at(-1);

        if (last?.value === reading.value) {
            sure[sure.length - 1] = { ...last, toSec: reading.toSec, readings: last.readings + reading.readings };
        } else {
            sure.push(reading);
        }
    }

    return sure.slice(1).flatMap((to, index) => {
        const from = sure[index];
        const hole = to.atSec - from.toSec;
        const comesBack = sure.filter((item) => item.value === from.value || item.value === to.value).length > 2;
        const doubt = looksAlike(from, to) && (comesBack || Math.min(from.readings, to.readings) < MIN_READINGS_ALIKE);
        return hole <= 0 || hole > MAX_HOLE_SEC || doubt ? [] : [{ from, to }];
    });
}

const counted = defineFact<Change>({
    id: "counter-changes",
    phrase: "a number that stands on the screen changes",
    none: "no number on the screen changes in a way that could be read for sure",
    find({ facts }) {
        const heights = median(factsOf(facts, "screen-text").map((line) => line.box.height));
        return counters(facts)
            .filter((readings) => readings[0].box.height >= heights * 0.8)
            .flatMap(changesOf)
            .map((change) => {
                const { from, to } = change;
                const at = (from.toSec + to.atSec) / 2;
                const more = Math.abs(to.value - from.value);
                return {
                    fromSec: at,
                    toSec: at + SHOWN_SEC,
                    peakSec: at,
                    score: 0.5 + Math.min(0.5, (more / Math.max(1, from.value, to.value)) * 0.5),
                    sure: Math.min(1, 0.6 + 0.05 * Math.min(from.readings, to.readings)),
                    say: `the counter on the screen goes from ${from.shown} to ${to.shown} between ${clockAt(from.toSec)} and ${clockAt(to.atSec)}`,
                    data: change,
                };
            });
    },
});

export class ScoreChange extends ClipEffect<typeof TEXT> {
    readonly id = "score-change";
    readonly title = "Score and money";
    readonly about =
        "A counter in the picture (lives, money, a donation goal) stands large for a moment when it changes.";
    readonly group = "picture";
    readonly needsItsMoment = true;
    readonly worth = 0.75;
    readonly limits = { perClip: { careful: 1, normal: 2, wild: 3 }, apartSec: 6, notWith: [] };
    readonly params = TEXT;
    // A goal of the stream that jumps by many subs is a present, and that is worth more than one more kill.
    readonly when = helped(counted, signal("sub-gift").helping(), 3);

    build(moment: Moment, own: ValuesOf<typeof TEXT>, scene: Scene): Built | Refused {
        const change = counted.of(moment);
        const text = own.text ?? (change ? `${change.from.shown} → ${change.to.shown}` : null);

        if (!text) {
            return refuse("no number changes there, so write the words yourself");
        }

        const names = nameMatcher(scene.context.viewers);
        const label = change?.to.label.split(" ").some((word) => names.isName(word)) ? "" : (change?.to.label ?? "");
        const during = spanOf(own.when, readable(moment, text, scene, SHOWN_SEC));
        const written = writeText({
            scene,
            own,
            text,
            during,
            sizes: [0.1, 0.085, 0.07],
            wanted: { x: 0.5, y: 0.6 },
            animate: { kind: "slideUp", ms: 200 },
            wrap: 0.72,
            insists: own.text !== null,
        });
        return "refused" in written
            ? written
            : {
                  ops: [written.op],
                  does: `Show "${text}" large at ${clockAt(during.fromSec)}${label ? ` for "${label}"` : ""}`,
                  note: "Compare it with the picture: the number was read by the text reader.",
                  ...during,
                  values: { ...written.values, text, when: during },
              };
    }
}

export const scoreChange = new ScoreChange();
