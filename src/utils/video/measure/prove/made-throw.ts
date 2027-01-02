/** A film of a ball that somebody throws up and catches, drawn in code: the pull on the ball is known. */

export interface MadeThrow {
    width: number;
    height: number;
    /** One byte for each pixel, picture after picture. */
    pixels: Uint8Array;
    flights: { fromSec: number; toSec: number }[];
    /** In the first picture. */
    ball: readonly [x: number, y: number];
    still: readonly (readonly [x: number, y: number])[];
    pixelsPerMetre: number;
}

interface Patch {
    size: number;
    values: Float32Array;
}

const SIZE = { width: 640, height: 360 } as const;
const PER_METRE = 160;
const BALL_RADIUS = 22;
const GROUND = [320, 300] as const;
const STILL = [
    [70, 60],
    [570, 70],
    [90, 200],
    [540, 210],
    [200, 110],
] as const;
/** The hand moves the ball for this long before it lets go, and after it has it again. */
const HAND_SEC = 0.14;
const REST_SEC = 0.6;
/** The shutter is open for half of the time between two pictures of 1/30 s. */
const SHUTTER_SEC = 1 / 60;
const BLUR_STEPS = 4;

/** Spots of several sizes: a wall with something on it, or a ball with a pattern. */
function spots(size: number, random: () => number): Patch {
    const values = new Float32Array(size * size).fill(128);

    for (const [cell, strength] of [
        [32, 40],
        [12, 45],
        [5, 30],
    ] as const) {
        const count = Math.ceil(size / cell) + 2;
        const grid = Float32Array.from({ length: count * count }, () => strength * (2 * random() - 1));

        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                values[y * size + x] += between(grid, count, x / cell, y / cell);
            }
        }
    }

    return { size, values };
}

/** The value between four neighbours. */
function between(values: Float32Array, size: number, x: number, y: number): number {
    const left = Math.max(0, Math.min(size - 2, Math.floor(x)));
    const top = Math.max(0, Math.min(size - 2, Math.floor(y)));
    const [u, v] = [Math.min(1, Math.max(0, x - left)), Math.min(1, Math.max(0, y - top))];
    const at = top * size + left;
    return (
        (1 - v) * ((1 - u) * values[at] + u * values[at + 1]) +
        v * ((1 - u) * values[at + size] + u * values[at + size + 1])
    );
}

/** Two throws after each other. Height in metres over the place where the hand rests. */
function throws(pull: number, speeds: readonly number[]) {
    const parts: { fromSec: number; speed: number }[] = [];
    let at = REST_SEC;

    for (const speed of speeds) {
        parts.push({ fromSec: at, speed });
        at += 2 * HAND_SEC + (2 * speed) / pull + REST_SEC;
    }

    const heightAt = (sec: number): number => {
        const part = parts.findLast(({ fromSec }) => sec >= fromSec);

        if (!part) {
            return 0;
        }

        const t = sec - part.fromSec;
        const air = (2 * part.speed) / pull;
        // The hand gives the speed evenly, and takes it again in the same way.
        const byHand = (one: number) => (0.5 * part.speed * one * one) / HAND_SEC;

        if (t < HAND_SEC) {
            return byHand(t);
        }

        const flying = t - HAND_SEC;
        const release = byHand(HAND_SEC);

        if (flying < air) {
            return release + part.speed * flying - 0.5 * pull * flying * flying;
        }

        const left = HAND_SEC - (flying - air);
        return left > 0 ? byHand(left) : 0;
    };
    return {
        seconds: at,
        heightAt,
        flights: parts.map(({ fromSec, speed }) => ({
            fromSec: fromSec + HAND_SEC,
            toSec: fromSec + HAND_SEC + (2 * speed) / pull,
        })),
    };
}

/** `timeOf` says when each picture was taken; the last one is the first after the film. */
export function madeThrow({
    pull,
    speeds,
    timeOf,
    shake,
    random,
}: {
    pull: number;
    speeds: readonly number[];
    timeOf: (picture: number) => number;
    /** 1 is a hand that holds a phone, 0 a tripod. */
    shake: number;
    random: () => number;
}): MadeThrow {
    const { width, height } = SIZE;
    const { seconds, heightAt, flights } = throws(pull, speeds);
    const wall = spots(width + 160, random);
    const pattern = spots(4 * BALL_RADIUS, random);
    const phase = Array.from({ length: 4 }, () => 2 * Math.PI * random());
    const wave = (size: number, rate: number, one: number, sec: number) =>
        shake * size * (Math.sin(rate * sec + phase[one]) - Math.sin(phase[one]));
    let count = 0;

    while (timeOf(count) < seconds) {
        count++;
    }

    const pixels = new Uint8Array(count * width * height);

    for (let picture = 0; picture < count; picture++) {
        const sec = timeOf(picture);
        const shift = [wave(6, 7, 0, sec), wave(5, 5, 1, sec)];
        const turn = wave(0.01, 3, 2, sec);
        const zoom = 1 + wave(0.01, 2, 3, sec);
        const [cos, sin] = [Math.cos(turn) / zoom, Math.sin(turn) / zoom];
        const ballY = Array.from(
            { length: BLUR_STEPS },
            (_, i) => GROUND[1] - PER_METRE * heightAt(sec + (SHUTTER_SEC * (i + 0.5)) / BLUR_STEPS - SHUTTER_SEC / 2)
        );

        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const [u, v] = [x - width / 2 - shift[0], y - height / 2 - shift[1]];
                const worldX = u * cos + v * sin + width / 2;
                const worldY = v * cos - u * sin + height / 2;
                let value = between(wall.values, wall.size, worldX + 80, worldY + 80);

                if (Math.abs(worldX - GROUND[0]) <= BALL_RADIUS + 1) {
                    let sum = 0;

                    for (const middle of ballY) {
                        const [dx, dy] = [worldX - GROUND[0], worldY - middle];
                        const inside = Math.min(1, Math.max(0, BALL_RADIUS + 0.5 - Math.hypot(dx, dy)));
                        const own =
                            inside > 0
                                ? between(pattern.values, pattern.size, dx + 2 * BALL_RADIUS, dy + 2 * BALL_RADIUS)
                                : 0;
                        sum += inside * (own + 30) + (1 - inside) * value;
                    }

                    value = sum / BLUR_STEPS;
                }

                pixels[(picture * height + y) * width + x] = Math.max(0, Math.min(255, value));
            }
        }
    }

    return { width, height, pixels, flights, ball: GROUND, still: STILL, pixelsPerMetre: PER_METRE };
}
