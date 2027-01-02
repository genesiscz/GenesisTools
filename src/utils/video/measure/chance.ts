/**
 * How many of so many windows stand this far from the usual by chance alone. The usual is itself worked out from few
 * values, so its middle and its spread are wrong by a little, and far values are more frequent than a table of the normal
 * curve says: 3.5 steps come in 1 of 100 windows against 20 values, and not in 1 of 2,000.
 */
export function byChance({ robustZ, runs, windows }: { robustZ: number; runs: number; windows: number }): number {
    // The median of n values has the variance pi / 2n, and the median deviation knows the spread as well as 0.37 n values.
    const steps = Math.abs(robustZ) / Math.sqrt(1 + Math.PI / (2 * runs));
    return windows * tailOf(steps, Math.max(1, 0.37 * runs));
}

/** Both tails of Student's t beyond a value. With t = sqrt(freedom) tan(a) its density is a power of a cosine. */
function tailOf(value: number, freedom: number): number {
    const area = (from: number): number => {
        const parts = 400;
        const width = (Math.PI / 2 - from) / parts;
        let sum = 0;

        for (let i = 0; i < parts; i++) {
            sum += Math.cos(from + (i + 0.5) * width) ** (freedom - 1);
        }

        return sum * width;
    };
    return area(Math.atan(value / Math.sqrt(freedom))) / area(0);
}

/** A moment worth a look: further off than its noise explains, and not one that so many windows give by themselves. */
export const standsOut = (chance: { robustZ: number; runs: number; windows: number }): boolean =>
    Math.abs(chance.robustZ) >= 3.5 && byChance(chance) < 0.5;
