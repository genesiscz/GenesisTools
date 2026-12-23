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
        const same = inBoth(words, longWords(during.map((call) => call.text).join(" ")));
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
