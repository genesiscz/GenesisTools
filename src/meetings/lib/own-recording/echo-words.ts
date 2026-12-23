import { removeDiacritics } from "@genesiscz/utils/string";
import type { EvidenceSegment } from "@genesiscz/utils/transcribe/evidence";

interface SpokenLine {
    side: EvidenceSegment["channel"];
    startSec: number;
    endSec: number;
    text: string;
    /** Where in the line's time somebody spoke; a line can span a long silence. Absent: the whole line. */
    spoken?: ReadonlyArray<readonly [number, number]>;
}

function spokenOf({ spoken, startSec, endSec }: SpokenLine): ReadonlyArray<readonly [number, number]> {
    return spoken ?? [[startSec, endSec]];
}

/** So many words of a microphone line, and at least half of them, are the call's words: the line is an echo. */
const ECHO_WORDS = 3;
/**
 * So many words in a row that the call does not say are speech of the line's own; before or after the echo two are
 * enough. A misheard echo is off by one or two, mostly inside. One own word beside an echo cannot be told from that.
 */
const OWN_WORDS = 3;
const OWN_WORDS_BESIDE = 2;

/** The words that carry a line. Short ones are in every second line, so they prove nothing. */
function longWords(text: string): string[] {
    return removeDiacritics(text.toLowerCase())
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length > 3);
}

/** A line has one text for all its speech, so the time of a word is an estimate, with this error for the line's speech. */
const WORD_ERROR = { sec: 1.5, share: 0.1 };

/** The time after so many seconds of a line's speech. */
function timeInSpeech(stretches: ReadonlyArray<readonly [number, number]>, speechSec: number): number {
    let left = Math.max(0, speechSec);

    for (const [from, to] of stretches) {
        if (left <= to - from) {
            return from + left;
        }

        left -= to - from;
    }

    return stretches.at(-1)![1];
}

/**
 * The long words of a call line that it says during another line, by their place in its text and in its speech. The
 * whole range of the estimate has to be there: beside a pause of the call, a word can belong to either side of it.
 */
function wordsDuring(call: SpokenLine, line: SpokenLine): string[] {
    const stretches = spokenOf(call);
    const speechSec = stretches.reduce((sum, [from, to]) => sum + to - from, 0);
    const error = WORD_ERROR.sec + WORD_ERROR.share * speechSec;
    const isDuring = (at: number) =>
        spokenOf(line).some(([from, to]) => from - 2 * error <= at && at <= to + 2 * error);
    const words = longWords(call.text);
    return words.filter((_word, index) => {
        const place = ((index + 0.5) / words.length) * speechSec;
        return [place - error, place + error].every((sec) => isDuring(timeInSpeech(stretches, sec)));
    });
}

/**
 * The lines without the echo that the sound did not show (`echoShares` misses a part of it when the loudspeakers
 * distort). It is the call's words in the call's order while the call says them. A person who repeats somebody does it
 * after the line, so that line stays.
 */
export function withoutEcho<Line extends SpokenLine>(lines: readonly Line[]): Line[] {
    const ofCall = lines.filter(({ side }) => side === "system");
    return lines.filter((line) => {
        const words = line.side === "mic" ? longWords(line.text) : [];

        if (words.length < ECHO_WORDS) {
            return true;
        }

        const during = ofCall.filter((call) =>
            spokenOf(call).some(([from, to]) => spokenOf(line).some(([start, end]) => from < end && start < to))
        );
        const echoed = inBoth(
            words,
            during.flatMap((call) => wordsDuring(call, line))
        );
        const same = echoed.filter(Boolean).length;
        const said = new Set(during.flatMap(({ text }) => longWords(text)));
        const isNew = (part: readonly string[]) => part.every((word) => !said.has(word));
        const isMixed =
            isNew(words.slice(0, OWN_WORDS_BESIDE)) ||
            isNew(words.slice(-OWN_WORDS_BESIDE)) ||
            echoed.some(
                (_is, at) => at + OWN_WORDS <= echoed.length && !echoed.slice(at, at + OWN_WORDS).some(Boolean)
            );
        return same < ECHO_WORDS || same < words.length / 2 || isMixed;
    });
}

/** Which words of `a` are in `b` too, in the same order. */
function inBoth(a: readonly string[], b: readonly string[]): boolean[] {
    // `most[i][j]`: how many words the ends of both lists from `i` and `j` have in common.
    const most = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));

    for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
            most[i]![j] = a[i] === b[j] ? most[i + 1]![j + 1]! + 1 : Math.max(most[i + 1]![j]!, most[i]![j + 1]!);
        }
    }

    let j = 0;
    return a.map((word, i) => {
        while (j < b.length && b[j] !== word && most[i]![j + 1] === most[i]![j]) {
            j++;
        }

        const isSame = b[j] === word && most[i]![j] === most[i + 1]![j + 1]! + 1;
        j += isSame ? 1 : 0;
        return isSame;
    });
}
