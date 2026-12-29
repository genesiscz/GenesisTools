import { median } from "@genesiscz/utils/math";
import { foldText } from "../screen-words";
import type { FrameNumbers, PictureTrack } from "./picture-track";
import { minutesOf, stretchesWhere } from "./screen-state";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

type Word = NonNullable<FrameNumbers["words"]>[number];

/** What a slot machine writes beside its numbers, in the languages of its players. */
const STAKE = /^(sazka|vklad|bet|totalbet|stake|einsatz|stawka|mise)/;
const CREDIT = /^(zustatek|kredit|hotovost|credit|balance|guthaben|saldo|minci)/;
const WIN = /^(celkova)?(vyhra|vyhrac|totalwin|win|gewinn|wygrana|gain)(?!aj|eg|r)/;
/** The number stands under its label. */
const BELOW = { across: 0.05, down: 0.05 };

/** "CZK4280.00" is 4280, "30 000,37 Kč" is 30000.37. */
export function amountOf(text: string): number | null {
    const digits = /\d[\d\s.,]*/.exec(text)?.[0].trim();

    if (!digits) {
        return null;
    }

    const cents = /[.,](\d{1,2})$/.exec(digits);
    const whole = (cents ? digits.slice(0, cents.index) : digits).replace(/\D/g, "");
    return whole ? Number(whole) + (cents ? Number(cents[1]) / 10 ** cents[1].length : 0) : null;
}

interface Labelled {
    amount: number;
    y: number;
}

/** "Win up to 10000x" is an advertisement of the machine. */
const TIMES = /\d\s*x\W*$/i;

function labelled(words: readonly Word[], label: RegExp): Labelled | null {
    for (const { text, box } of words) {
        if (!label.test(foldText(text)) || TIMES.test(text)) {
            continue;
        }

        const under = words.find(
            (other) =>
                Math.abs(other.box.x - box.x) <= BELOW.across &&
                other.box.y > box.y &&
                other.box.y - box.y <= BELOW.down &&
                /^\W*(czk|kč|€|\$)?\W*\d/i.test(other.text)
        );
        const amount = amountOf(text) ?? (under ? amountOf(under.text) : null);

        if (amount !== null) {
            return { amount, y: box.y };
        }
    }

    return null;
}

const has = (words: readonly Word[], label: RegExp) => words.some(({ text }) => label.test(foldText(text)));

export const showsSlots = ({ words }: Pick<FrameNumbers, "words">): boolean =>
    words !== undefined && has(words, STAKE) && has(words, CREDIT);

/** A state of many minutes: he plays a slot machine. Long tones and shouts of "win" belong to the machine then. */
export class GamblingSignal extends ClipSignal {
    readonly id = "gambling";
    readonly title = "He gambles";
    readonly group = "game";
    readonly reason = "game";
    readonly needs = ["screen"] as const;
    readonly words = {
        noun: "stretch in which he gambles",
        phrase: "he plays a slot machine",
        none: "he never gambles",
    };

    measure({ picture }: SignalInput): SignalSpan[] {
        return (picture ? stretchesWhere(picture, showsSlots) : []).map((stretch) => ({
            ...stretch,
            peakSec: stretch.fromSec,
            score: 1,
            sure: 0.9,
            say: `he plays a slot machine for ${minutesOf(stretch)}`,
        }));
    }
}

/** A slot machine shouts "BIG WIN" at every small one. This many times the stake is one that people clip. */
const LEAST_TIMES = 100;
const FULL_TIMES = 1000;
const ONE_ROW = 0.12;
/** One reading of the stake can lose its comma. */
const STAKE_WITHIN_SEC = 90;

export function bigWins(picture: PictureTrack): Array<{ atSec: number; times: number; win: number }> {
    const read = picture.frames.filter(showsSlots).map(({ atSec, words = [] }) => {
        const stake = labelled(words, STAKE);
        const win = labelled(words, WIN);
        // Both stand in the row of the money, under the reels.
        const isRow = stake !== null && win !== null && Math.abs(stake.y - win.y) <= ONE_ROW;
        return { atSec, stake: stake?.amount, win: isRow ? win.amount : undefined };
    });
    // The readings are in the order of time, so the ones near each other are one stretch that only moves forward.
    let first = 0;
    let end = 0;
    const counted = read.flatMap(({ atSec, win }) => {
        if (win === undefined) {
            return [];
        }

        while (read[first].atSec < atSec - STAKE_WITHIN_SEC) {
            first++;
        }

        while (end < read.length && read[end].atSec <= atSec + STAKE_WITHIN_SEC) {
            end++;
        }

        const stake = median(read.slice(first, end).flatMap((other) => (other.stake ? [other.stake] : [])));
        const times = stake ? Math.round(win / stake) : 0;
        return [{ atSec, win, times, isLarge: Boolean(win && stake && win >= LEAST_TIMES * stake) }];
    });
    // The machine shows the same win until the next turn: it is cleared, or another number stands there. One other
    // number that is read once and is no large win is a misread digit.
    let shown: number | undefined;
    return counted.flatMap(({ atSec, win, times, isLarge }, i) => {
        if (win === shown) {
            return [];
        }

        if (isLarge || win === 0 || counted[i + 1]?.win === win) {
            shown = win;
        }

        return isLarge ? [{ atSec, win, times }] : [];
    });
}

export class BigWinSignal extends ClipSignal {
    readonly id = "big-win";
    readonly title = "Wins a hundred times the stake";
    readonly group = "game";
    readonly reason = "game";
    readonly needs = ["screen"] as const;
    override readonly weight = 9;
    readonly words = { noun: "large win", phrase: "he wins a hundred times his stake", none: "he wins nothing large" };

    measure({ picture }: SignalInput): SignalSpan[] {
        return (picture ? bigWins(picture) : []).map(({ atSec, times }) => ({
            fromSec: atSec - 5,
            toSec: atSec + 5,
            peakSec: atSec,
            score: Math.min(1, 0.5 + (0.5 * (times - LEAST_TIMES)) / (FULL_TIMES - LEAST_TIMES)),
            sure: 0.8,
            say: `he wins ${times} times his stake`,
        }));
    }
}
