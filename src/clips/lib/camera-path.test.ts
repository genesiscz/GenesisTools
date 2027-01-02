import { describe, expect, test } from "bun:test";
import { FOCUS_TRACK_MAX } from "@genesiscz/utils/recording-editor/focus-track";
import { planCamera } from "./camera-path";
import type { FactsFile } from "./facts";
import type { LayoutSpan } from "./layout";

const head = (atSec: number, x: number, width = 0.1) => ({
    kind: "head" as const,
    atSec,
    box: { x: x - width / 2, y: 0.2, width, height: width * 1.8 },
    mouthOpen: null,
});

const fileOf = (facts: FactsFile["facts"], durationSec: number): FactsFile => ({
    version: 1,
    movie: "/tmp/a.mp4",
    durationSec,
    sensors: [],
    facts,
});

describe("the path of the camera", () => {
    test("comes to an end for a source with more shots than a track holds", () => {
        const count = FOCUS_TRACK_MAX + 100;
        // Each sample is much larger or smaller than the one before, so each one is a shot of its own.
        const facts = Array.from({ length: count }, (_, i) => head(i * 0.5, 0.5, i % 2 === 0 ? 0.08 : 0.16));
        const keys = planCamera({ facts: fileOf(facts, count * 0.5), shown: 0.316, spans: [] })?.keys ?? [];

        expect(keys.length).toBeGreaterThan(0);
        expect(keys.length).toBeLessThanOrEqual(FOCUS_TRACK_MAX);
    });

    test("keeps its keys in time order where a cut lands on the edge of a scene before it", () => {
        const facts = Array.from({ length: 40 }, (_, i) => {
            const atSec = i * 0.2;
            return atSec < 4 ? head(atSec, 0.3 + i * 0.012) : head(atSec, 0.75, 0.2);
        });
        // The scene starts 0.4 s before the first sample of the new angle, so the cut lands there.
        const spans: LayoutSpan[] = [
            { kind: "head", fromSec: 0, toSec: 3.6 },
            { kind: "head", fromSec: 3.6, toSec: 8 },
        ] as LayoutSpan[];
        const keys = planCamera({ facts: fileOf(facts, 8), shown: 0.316, spans })?.keys ?? [];
        const times = keys.map((key) => key.atUs);

        expect(keys.some((key) => key.ease === "cut" && key.atUs === 3_600_000)).toBe(true);
        expect(times).toEqual([...times].sort((a, b) => a - b));
    });
});
