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

/** The words that carry a line. Short ones are in every second line, so they prove nothing. */
function longWords(text: string): string[] {
    return removeDiacritics(text.toLowerCase())
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length > 3);
}

/** A line has one text for all its speech, so the time of a word is an estimate, with this error for the line's speech. */
const WORD_ERROR = { sec: 1.5, share: 0.1 };

/** The long words of a call line that it says during another line, by their place in its text and in its speech. */
function wordsDuring(call: SpokenLine, line: SpokenLine): string[] {
    const stretches = spokenOf(call);
    const speechSec = stretches.reduce((sum, [from, to]) => sum + to - from, 0);
    const error = WORD_ERROR.sec + WORD_ERROR.share * speechSec;
    const words = longWords(call.text);
    return words.filter((_word, index) => {
        let left = ((index + 0.5) / words.length) * speechSec;
        const own = stretches.find(([from, to]) => {
            const isHere = left <= to - from;
            left -= isHere ? 0 : to - from;
            return isHere;
        });
        const at = own ? own[0] + left : call.endSec;
        return spokenOf(line).some(([from, to]) => from - error <= at && at <= to + error);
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
        const same = inBoth(
            words,
            during.flatMap((call) => wordsDuring(call, line))
        );
        return same < ECHO_WORDS || same < words.length / 2;
    });
}

/** How many words both lists have in the same order. */
function inBoth(a: readonly string[], b: readonly string[]): number {
    let row = new Array<number>(b.length + 1).fill(0);

    for (const word of a) {
        const next = [0];

        for (const [index, other] of b.entries()) {
            next.push(word === other ? row[index]! + 1 : Math.max(next[index]!, row[index + 1]!));
        }

        row = next;
    }

    return row.at(-1)!;
}
