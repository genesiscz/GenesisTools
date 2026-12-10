/**
 * The duplicate finder (M3-17): items whose titles share most of their words with the one being written. It ranks a
 * list the store already gave (`list` rows), so it costs no call of its own.
 */
const STOP_WORDS = new Set([
    "the",
    "and",
    "for",
    "with",
    "from",
    "that",
    "this",
    "when",
    "into",
    "not",
    "are",
    "was",
    "has",
    "have",
    "its",
    "but",
    "out",
    "all",
    "any",
    "can",
    "does",
    "too",
    "via",
    "per",
    "spotted",
    "copy",
    "follow",
    "recheck",
]);

/** The words of a title that say something: lower case, three letters or more, no filler. */
export function titleWords(title: string): string[] {
    const words = title
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length >= 3 && !STOP_WORDS.has(word));
    return [...new Set(words)];
}

/** How much two word sets share, 0 to 1 (the Dice coefficient). */
export function similarity(a: readonly string[], b: readonly string[]): number {
    if (a.length === 0 || b.length === 0) {
        return 0;
    }

    const other = new Set(b);
    const shared = a.filter((word) => other.has(word)).length;
    return (2 * shared) / (a.length + b.length);
}

export interface SimilarOptions {
    exclude?: readonly string[];
    limit?: number;
    /** The smallest share that counts as similar. */
    min?: number;
}

/** The rows most like the title, best first. */
export function rankSimilar<T extends { ref: string; title: string }>(
    title: string,
    rows: readonly T[],
    { exclude = [], limit = 3, min = 0.5 }: SimilarOptions = {}
): (T & { score: number })[] {
    const words = titleWords(title);

    if (words.length === 0) {
        return [];
    }

    return rows
        .filter((row) => !exclude.includes(row.ref))
        .map((row) => ({ ...row, score: similarity(words, titleWords(row.title)) }))
        .filter((row) => row.score >= min)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
}
