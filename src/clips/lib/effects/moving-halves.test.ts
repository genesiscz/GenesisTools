import { describe, expect, test } from "bun:test";
import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { followPath } from "@genesiscz/utils/video/follow-path";
import type { FactsFile } from "../facts";
import { movingHalves } from "./moving-halves";

const window = { x: 0.6, y: 0.1, width: 0.3, height: 0.4 };
const crop = { x: 0.65, y: 0.15, width: 0.1, height: 0.2 };

/** One webcam window for four seconds, and a face with its middle at `x(atSec)`. */
const facts = (secs: number[], x: (atSec: number) => number): FactsFile => ({
    version: 1,
    movie: "/tmp/a.mp4",
    durationSec: 4,
    sensors: [],
    facts: [
        { kind: "webcam-box", fromSec: 0, toSec: 4, box: window, score: 1 },
        ...secs.map((atSec) => ({
            kind: "head" as const,
            atSec,
            box: { x: x(atSec) - 0.03, y: 0.2, width: 0.06, height: 0.1 },
            mouthOpen: null,
        })),
    ],
});

const face: EditOp = {
    op: "layerAdd",
    kind: "video",
    name: "Face",
    startUs: 0,
    endUs: 4_000_000,
    x: 0.5,
    y: 0.25,
    width: 1,
    crop,
};

const trackOf = (ops: EditOp[]) => (ops[0].op === "layerAdd" ? (ops[0].track ?? []) : []);

describe("a face that follows in its half", () => {
    test("stays with the face where it reaches the edge of the camera window", () => {
        const secs = Array.from({ length: 20 }, (_, i) => i * 0.2);
        const moving = (atSec: number) => 0.62 + atSec * 0.07;
        const keys = trackOf(movingHalves([face], { facts: facts(secs, moving), follow: true }));
        const sights = secs.map((atSec) => ({ atSec, x: moving(atSec), y: 0.25 }));

        for (const point of followPath(sights, crop.width)) {
            const wanted = Math.min(Math.max(point.x - crop.width / 2, window.x), window.x + window.width - crop.width);
            const atUs = Math.round(point.atSec * 1e6);
            const after = keys.findIndex((key) => key.atUs >= atUs);
            const [from, to] = [keys[Math.max(0, after - 1)], keys[after === -1 ? keys.length - 1 : after]];
            const share = to.atUs > from.atUs ? (atUs - from.atUs) / (to.atUs - from.atUs) : 0;
            const got = (from.crop?.x ?? 0) + ((to.crop?.x ?? 0) - (from.crop?.x ?? 0)) * Math.min(1, share);

            expect(Math.abs(got - wanted)).toBeLessThan(0.004);
        }
    });

    test("is followed even when it is seen only where its stretch starts and ends", () => {
        const still = trackOf(movingHalves([face], { facts: facts([0, 4], () => 0.82), follow: true }));

        expect(still[0]?.crop?.x).toBeCloseTo(0.77, 3);

        const moving = trackOf(
            movingHalves([face], { facts: facts([0, 4], (atSec) => (atSec < 1 ? 0.68 : 0.82)), follow: true })
        );

        expect(moving.at(-1)?.atUs).toBe(4_000_000);
        expect(moving.at(-1)?.crop?.x).toBeGreaterThan(moving[0].crop?.x ?? 1);
    });
});
