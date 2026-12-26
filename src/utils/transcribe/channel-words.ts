import type { EvidenceSegment } from "./evidence";
import { foldWord } from "./terms";

/** How far from a line a segment may lie and still hold its words: a recorder's segments lag behind the transcript. */
const NEAR_SEC = 12;

/** How much of a line's words each channel's own segments hold, in order. */
export interface ChannelWords {
    /** The line's words that were compared. */
    readonly words: number;
    /** Their share in the microphone's segments, 0 to 1. */
    readonly mic: number;
    /** Their share in the call's segments, 0 to 1. */
    readonly call: number;
}

interface SpokenLine {
    text: string;
    startSec: number;
    endSec: number;
}

/** The words of a text as the recorder and the transcript compare: no accents, no case, no marks. */
export function spokenWords(text: string): string[] {
    return foldWord(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** How many words both lists hold in the same order. */
export function sharedInOrder(a: readonly string[], b: readonly string[]): number {
    let before = new Array<number>(b.length + 1).fill(0);
    for (const word of a) {
        const row = [0];
        for (const [at, other] of b.entries()) {
            row.push(word === other ? before[at]! + 1 : Math.max(before[at + 1]!, row[at]!));
        }

        before = row;
    }

    return before[b.length]!;
}

/**
 * The words of a line in what the recorder wrote down for each channel by itself. A line may run over two segments, so
 * each segment is read alone and with the next one of its channel. Undefined for a line without a word.
 */
export function channelWords(line: SpokenLine, segments: readonly EvidenceSegment[]): ChannelWords | undefined {
    const spoken = spokenWords(line.text);
    if (!spoken.length) {
        return undefined;
    }

    const share = (channel: EvidenceSegment["channel"]) => {
        const near = segments
            .filter(
                (segment) =>
                    segment.channel === channel &&
                    segment.endSec > line.startSec - NEAR_SEC &&
                    segment.startSec < line.endSec + NEAR_SEC
            )
            .map((segment) => spokenWords(segment.text ?? ""));
        const held = near.map((words, at) => sharedInOrder(spoken, [...words, ...(near[at + 1] ?? [])]));
        return Math.max(0, ...held) / spoken.length;
    };
    return { words: spoken.length, mic: share("mic"), call: share("system") };
}
