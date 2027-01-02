import { describe, expect, test } from "bun:test";
import { followPath, thinPath } from "./follow-path";

const VIEW = 0.3;
const sights = (count: number, x: (atSec: number) => number, skip: (atSec: number) => boolean = () => false) =>
    Array.from({ length: count }, (_, index) => index / 5)
        .filter((atSec) => !skip(atSec))
        .map((atSec) => ({ atSec, x: x(atSec), y: 0.4 }));

describe("followPath", () => {
    test("a detector that trembles does not move the camera", () => {
        const path = followPath(
            sights(60, (atSec) => 0.5 + (Math.round(atSec * 5) % 2 ? 0.002 : -0.002)),
            VIEW
        );

        expect(Math.max(...path.map((point) => point.x)) - Math.min(...path.map((point) => point.x))).toBeLessThan(
            0.001
        );
    });

    test("a movement is followed without lag", () => {
        const path = followPath(
            sights(40, (atSec) => 0.2 + atSec * 0.08),
            VIEW
        );

        for (const point of path.slice(5, -5)) {
            expect(Math.abs(point.x - (0.2 + point.atSec * 0.08))).toBeLessThan(0.006);
        }
    });

    test("it waits where the point went out and comes over before it is back", () => {
        const path = followPath(
            sights(
                50,
                (atSec) => (atSec < 4 ? 0.3 : 0.7),
                (atSec) => atSec > 2 && atSec < 7
            ),
            VIEW
        );
        const at = (sec: number) => path.find((point) => Math.abs(point.atSec - sec) < 0.11)?.x;

        expect(at(4)).toBeCloseTo(0.3, 2);
        expect(at(7.2)).toBeCloseTo(0.7, 2);
    });
});

describe("thinPath", () => {
    test("keeps the corners and leaves out the straight way", () => {
        const points = [0, 1, 2, 3, 4].map((atSec) => ({ atSec, x: Math.min(atSec, 2) * 0.1, y: 0 }));

        expect(thinPath(points, 0.003).map((point) => point.atSec)).toEqual([0, 2, 4]);
    });
});
