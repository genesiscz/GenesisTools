/**
 * A block of words on screen that a cut goes through: it ends where the cut begins, and the rest starts after it. A
 * block that only reaches into a cut at one end stays as it is: the cut time never plays, and the words come back when
 * the cut moves out again.
 */

export interface TextSpan {
    from: number;
    to: number;
}

export interface TextBlockTimes {
    from: number;
    to: number;
    text: string;
    /** When each word is said, one entry for each word of the text. */
    words?: TextSpan[];
}

/** A piece shorter than this is a flash that nobody reads. */
export const SHORTEST_PIECE_SEC = 0.25;

/**
 * The two pieces, or the one that is left of the block, or none when both are too short to read. Null only when the cut
 * does not go through the block, which then stays as it is.
 */
export function splitAround(block: TextBlockTimes, cut: TextSpan, least = SHORTEST_PIECE_SEC): TextBlockTimes[] | null {
    if (!(block.from < cut.from && block.to > cut.to)) {
        return null;
    }

    const tokens = block.text.split(/\s+/u).filter(Boolean);
    const words = block.words?.length === tokens.length ? block.words : null;
    const pieceOf = (from: number, to: number, isIn: (middle: number) => boolean): TextBlockTimes => {
        if (!words) {
            return { from, to, text: block.text };
        }

        const at = words.flatMap((word, index) => (isIn((word.from + word.to) / 2) ? [index] : []));
        const held = at.map((index) => ({
            from: Math.max(from, Math.min(to, words[index].from)),
            to: Math.max(from, Math.min(to, words[index].to)),
        }));
        return { from, to, text: at.map((index) => tokens[index]).join(" "), words: held };
    };
    const pieces = [
        pieceOf(block.from, cut.from, (middle) => middle < cut.from),
        pieceOf(cut.to, block.to, (middle) => middle >= cut.to),
    ].filter((piece) => piece.text !== "" && piece.to - piece.from >= least);
    return pieces;
}

/** The stretches that stand between the kept parts of a movie. */
export function gapsBetween(kept: ReadonlyArray<TextSpan>): TextSpan[] {
    const gaps: TextSpan[] = [];
    let until: number | null = null;

    for (const part of [...kept].sort((a, b) => a.from - b.from)) {
        if (until !== null && part.from > until + 0.001) {
            gaps.push({ from: until, to: part.from });
        }

        until = until === null ? part.to : Math.max(until, part.to);
    }

    return gaps;
}

/** Every block of a list, cut at every gap. */
export function splitAtGaps<B extends TextBlockTimes>(blocks: readonly B[], gaps: readonly TextSpan[]): B[] {
    return gaps.reduce<B[]>(
        (list, gap) =>
            list.flatMap((block) => splitAround(block, gap)?.map((piece) => ({ ...block, ...piece })) ?? [block]),
        [...blocks]
    );
}
