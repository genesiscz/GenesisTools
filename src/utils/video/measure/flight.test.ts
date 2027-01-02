import { describe, expect, test } from "bun:test";
import type { Channel, Clock, Subject } from "./channel";
import { fall } from "./detectors/fall";
import { gatherEvidence } from "./evidence";
import { fitFall, flightsOf, speedForEarth } from "./flight";
import { inMetres, type Length } from "./length";
import { runDetectors } from "./run";
import { rowOf } from "./say";
import { type Camera, cameraMotion, type Path, placeNoise, steady } from "./steady";
import { heightOf } from "./thing";

/** Numbers that look random and are the same in each run. */
function dice(seed: number) {
    let state = seed * 7919 + 17;
    const even = () => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state / 2147483648;
    };
    return () => Math.sqrt(-2 * Math.log(even() + 1e-12)) * Math.cos(2 * Math.PI * even());
}

interface Film {
    fps: number;
    pull: number;
    seed: number;
}

const PER_METRE = 77;
const UP_SPEED = { 1.62: 1.1, 9.81: 2.9 } as const;

/** Somebody stands, bends his knees, jumps, lands and stands again. Each change of speed takes its time. */
function jumpHeight(sec: number, pull: number, speed: number): number {
    const bend = 0.25;
    const push = (2 * bend) / speed;
    const air = (2 * speed) / pull;
    const t = sec - 1;

    if (t < 0) {
        return 0;
    }

    if (t < 0.4) {
        return (-bend * (1 - Math.cos((Math.PI * t) / 0.4))) / 2;
    }

    const up = t - 0.4;

    if (up < push) {
        return -bend + (0.5 * speed * up * up) / push;
    }

    const flying = up - push;

    if (flying < air) {
        return speed * flying - 0.5 * pull * flying * flying;
    }

    const down = flying - air;
    return down < push ? -speed * down + (0.5 * speed * down * down) / push : -bend;
}

/** The film of the jump with a shaking, turning and zooming camera, 20 still points and one that walks. */
function film({ fps, pull, seed }: Film) {
    const roll = dice(seed);
    const speed = pull > 5 ? UP_SPEED[9.81] : UP_SPEED[1.62];
    const count = Math.round(fps * 4.5);
    const clock: Clock = {
        kind: "frames",
        atSec: Float64Array.from({ length: count }, (_, i) => 5 + i / fps),
        isRepeat: new Uint8Array(count),
        shots: [{ fromSec: 5, toSec: 9.5 }],
    };
    const shake = Array.from({ length: count }, (_, i) => {
        const t = i / fps;
        const wave = (size: number, rate: number, phase: number) =>
            size * (Math.sin(rate * t + phase + seed) - Math.sin(phase + seed));
        return { x: wave(6, 7, 0), y: wave(5, 5, 1), turn: wave(0.01, 3, 2), zoom: 1 + wave(0.01, 2, 3) };
    });
    const seen = (place: (i: number) => [number, number]): Path => {
        const x = new Float64Array(count);
        const y = new Float64Array(count);

        for (const [i, { turn, zoom, ...shift }] of shake.entries()) {
            const [u, v] = place(i);
            x[i] = zoom * (u * Math.cos(turn) - v * Math.sin(turn)) + shift.x + 0.1 * roll();
            y[i] = zoom * (u * Math.sin(turn) + v * Math.cos(turn)) + shift.y + 0.1 * roll();
        }

        return { clock, x, y, noise: placeNoise(x, y) };
    };
    const still = Array.from({ length: 20 }, (_, i) =>
        seen(() => [40 + 31 * ((i * 7) % 20), 30 + 23 * ((i * 11) % 20)])
    );
    const walker = seen((i) => [100 + i, 200]);
    const thing = seen((i) => [300 + i * 0.3, 400 - PER_METRE * jumpHeight(i / fps, pull, speed)]);
    // Somebody draws a length of 66 cm and misses its ends a little.
    const length: Length = {
        pixels: 0.66 * PER_METRE + 1.5 * roll(),
        pixelsError: 3,
        metres: 0.66,
        metresError: 0.005,
        source: "a made film",
    };
    return { thing, still: [...still, walker], length };
}

function measure(made: ReturnType<typeof film>) {
    const camera = cameraMotion(made.still);

    if ("lost" in camera) {
        throw new Error(camera.lost);
    }

    const height = inMetres(steady(made.thing, camera), made.length, { of: "thing:pack" });
    const flights = flightsOf(height);
    return { camera, height, flights, fall: fitFall(height, flights[0], made.length) };
}

describe("a jump in a film of a shaking camera", () => {
    test("the true pull lies inside the printed error in 19 of 20 films, at each rate", () => {
        const films = [24, 30, 60].flatMap((fps) =>
            [1.62, 9.81].flatMap((pull) => Array.from({ length: 30 }, (_, seed) => ({ fps, pull, seed })))
        );
        const held = films.filter((one) => {
            const { fall } = measure(film(one));
            return (
                "acceleration" in fall &&
                "plus" in fall.error &&
                Math.abs(fall.acceleration - one.pull) <= fall.error.plus
            );
        });
        expect(held.length / films.length).toBeGreaterThanOrEqual(0.95);
    });

    test("finds the one flight, leaves the walker out, and names the scale as the largest part", () => {
        const { camera, flights, fall } = measure(film({ fps: 30, pull: 1.62, seed: 3 }));
        expect(camera.used).toBe(20);
        expect(camera.restPx).toBeLessThan(0.3);
        expect(flights).toHaveLength(1);
        expect(flights[0].toSec - flights[0].fromSec).toBeGreaterThan(0.8);
        expect("error" in fall && "parts" in fall.error && fall.error.parts[0].from).toBe("scale");
    });

    test("is not pulled by points that lie on the one who jumps, or that jump away late", () => {
        const { thing, still, length } = film({ fps: 30, pull: 1.62, seed: 4 });
        const onHim = Array.from(
            { length: 5 },
            (_, i): Path => ({
                ...thing,
                x: thing.x.map((x) => x + 9 * i),
                y: thing.y.map((y) => y - 7 * i),
            })
        );
        const late = still
            .slice(0, 2)
            .map((path): Path => ({ ...path, x: path.x.map((x, i) => (i > 90 ? x - 32 : x)) }));
        const made = measure({ thing, still: [...late, ...still.slice(2), ...onHim], length });
        expect(made.camera.used).toBe(20);
        expect(made.camera.restPx).toBeLessThan(0.3);
        expect(made.fall).toMatchObject({ acceleration: expect.closeTo(1.62, 0) });
    });

    test("refuses what is no free flight, too few frames and lost points", () => {
        const { height } = measure(film({ fps: 24, pull: 9.81, seed: 1 }));
        const length = film({ fps: 24, pull: 9.81, seed: 1 }).length;
        expect(fitFall(height, { fromSec: 5, toSec: 9 }, length)).toHaveProperty("refused");
        expect(fitFall(height, { fromSec: 6.8, toSec: 6.95 }, length)).toHaveProperty("refused");
        expect(cameraMotion([])).toHaveProperty("lost");
        const { still } = film({ fps: 24, pull: 9.81, seed: 1 });
        const gone = still.map((path) => ({ ...path, x: path.x.map((x, i) => (i > 30 ? Number.NaN : x)) }));
        expect(cameraMotion(gone)).toEqual({ lost: "the still points were seen in 31 of 108 frames" });
    });

    test("somebody who stands still does not fly", () => {
        const { thing, still, length } = film({ fps: 30, pull: 9.81, seed: 5 });
        const standing: Path = { ...thing, y: thing.y.map((y, i) => (i < 25 ? y : Number.NaN)) };
        const camera = cameraMotion(still) as Camera;
        expect(flightsOf(inMetres(steady(standing, camera), length, { of: "thing:pack" }))).toEqual([]);
    });
});

test("the detector goes from followed places to a value with its assumptions, and says why it cannot", () => {
    const { thing, still, length } = film({ fps: 30, pull: 1.62, seed: 2 });
    const places = (of: Subject, { clock, x, y }: Path): Channel[] => [
        { name: "point.x", of, clock, values: x, noise: 0.1 },
        { name: "point.y", of, clock, values: y, noise: 0.1 },
    ];
    const names = still.map((_, i): Subject => `thing:still-${i}`);
    const channels = [...places("thing:pack", thing), ...still.flatMap((path, i) => places(names[i], path))];
    const look = (points: readonly Subject[]) => {
        const height = heightOf(channels, { thing: "thing:pack", still: points, length });
        const lost = "missing" in height;
        const evidence = gatherEvidence({
            channels: lost ? [] : [height],
            length,
            absent: lost ? { "thing.height/thing:pack": height.missing } : {},
        });
        return runDetectors([fall], evidence, ["thing:pack"]);
    };
    const { readings, baselines } = look(names);
    expect(readings).toHaveLength(1);
    const row = rowOf(readings[0], baselines);
    expect(row.value).toMatch(/^1\.[5-7]\d m\/s2$/);
    expect(row.error).toMatch(/^plus or minus 0\.\d\d, mostly from the scale$/);
    expect(row.assumes).toContain("the film plays at its real speed");
    expect(readings[0].say).toContain("times this speed it would be 9.81");
    expect(look([]).ran).toEqual([
        {
            detector: "fall",
            of: "thing:pack",
            answer: "missing",
            because: "no still point of the background was followed",
            windows: 0,
        },
    ]);
});

test("says how fast the film would have to play for the pull of the Earth", () => {
    expect(speedForEarth(1.62)).toBeCloseTo(2.46, 2);
});
