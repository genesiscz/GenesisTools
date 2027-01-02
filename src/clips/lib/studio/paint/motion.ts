/** Movement with weight, as pure functions of the time in seconds. */

export const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
export const mixed = (from: number, to: number, share: number) => from + (to - from) * share;

/** 0 before the start, 1 at rest. In between it goes past its place and comes back, as a thing on a spring does. */
export function spring(at: number, { hz = 2.2, damp = 0.42 }: { hz?: number; damp?: number } = {}): number {
    if (at <= 0) {
        return 0;
    }

    const turn = 2 * Math.PI * hz;
    const own = turn * Math.sqrt(1 - damp * damp);
    return 1 - Math.exp(-damp * turn * at) * (Math.cos(own * at) + ((damp * turn) / own) * Math.sin(own * at));
}

/** A push that dies out: 0 at first, up at once, then to and fro around 0. */
export function jolt(at: number, { hz = 2.6, damp = 0.2 }: { hz?: number; damp?: number } = {}): number {
    if (at <= 0) {
        return 0;
    }

    const turn = 2 * Math.PI * hz;
    return Math.exp(-damp * turn * at) * Math.sin(turn * at);
}

/** How high a falling thing stands, 1 at the start and 0 on the floor, with two smaller jumps after the first hit. */
export function falling(at: number, seconds: number, back = 0.3): number {
    if (at <= 0) {
        return 1;
    }

    if (at < seconds) {
        return 1 - (at / seconds) ** 2;
    }

    let [since, jump] = [at - seconds, back];

    for (let hits = 0; hits < 2; hits++) {
        // A jump to a share h of the height takes twice the time of a fall from h.
        const half = seconds * Math.sqrt(jump);

        if (since < 2 * half) {
            return jump * (1 - ((since - half) / half) ** 2);
        }

        since -= 2 * half;
        jump *= back;
    }

    return 0;
}

/** The same number between 0 and 1 for the same seed, so a drawing is the same in every run. */
export function chance(seed: number): number {
    const value = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
    return value - Math.floor(value);
}

/** Where the camera stands while things hit the ground. */
export function shaken(at: number, hits: ReadonlyArray<{ at: number; power: number }>): { x: number; y: number } {
    let [x, y] = [0, 0];

    for (const hit of hits) {
        const since = at - hit.at;

        if (since > 0 && since < 0.6) {
            const left = hit.power * Math.exp(-since * 9);
            x += left * 0.5 * Math.sin(since * 71);
            y += left * Math.cos(since * 58);
        }
    }

    return { x, y };
}

/** True for the short moment in which eyes are shut; every pair of eyes has its own seed. */
export function blinks(at: number, seed = 0): boolean {
    const every = 2.1 + chance(seed) * 1.4;
    return (at + chance(seed + 9) * every) % every < 0.12;
}
