export interface Felt {
    /** The 95th percentile of a fixed loop, in ms. About 9 ms on an idle M3 Max. */
    loopMs: number;
    /** The 95th percentile of how late a timer of 2 ms fires, in ms. */
    lateMs: number;
}

const LOOP_STEPS = 1_500_000;

function loop(seed: number): number {
    let x = seed;

    for (let i = 0; i < LOOP_STEPS; i++) {
        x = (x * 31 + i) | 0;
    }

    return x;
}

const p95 = (values: number[]): number => values.sort((a, b) => a - b)[Math.floor(values.length * 0.95)] ?? 0;

/**
 * What a program of the person feels: a small loop at normal priority, again and again for `forMs`. It rises when
 * other work of the normal class takes the cores, and stays flat beside work at `utility`.
 */
export async function feltNow(forMs = 1_000): Promise<Felt> {
    // Compiled first, so the first loops do not count as a slow Mac.
    let x = loop(loop(1));
    const loops: number[] = [];
    const late: number[] = [];
    const end = performance.now() + forMs;

    while (performance.now() < end) {
        const start = performance.now();
        x = loop(x);
        const between = performance.now();
        await Bun.sleep(2);
        loops.push(between - start);
        late.push(performance.now() - between - 2);
    }

    // The sum is used, so no compiler drops the loop.
    return { loopMs: p95(loops) + (x === 0.5 ? 1 : 0), lateMs: Math.max(0, p95(late)) };
}
