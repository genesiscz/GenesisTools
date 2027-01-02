/** A copy in a random order (Fisher and Yates). */
export function shuffled<T>(items: readonly T[], random: () => number): T[] {
    const copy = [...items];

    for (let i = copy.length - 1; i > 0; i--) {
        const other = Math.floor(random() * (i + 1));
        [copy[i], copy[other]] = [copy[other], copy[i]];
    }

    return copy;
}

/** The same numbers from 0 to 1 for the same seed, so that a run can be made again. */
export function seededRandom(seed: number): () => number {
    let value = seed >>> 0;
    return () => {
        value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
        return value / 4294967296;
    };
}
