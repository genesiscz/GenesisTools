import { describe, expect, test } from "bun:test";
import { planCamera } from "./camera-path";
import type { FactsFile } from "./facts";
import { followTalker, splitStretches, type TwoFrame, twoPeople } from "./two-people";

const screen = { source: { width: 1920, height: 1080 }, canvas: { width: 1080, height: 1920 } };

/** Two heads far apart, five readings a second; a talking mouth opens and closes, a still one does not. */
function twoFacts(talks: (atSec: number) => { left: boolean; right: boolean }): FactsFile {
    const facts: FactsFile["facts"] = [];

    for (let i = 0; i < 60; i++) {
        const atSec = i * 0.2;
        const talking = talks(atSec);
        const mouth = (speaks: boolean) => (speaks && i % 2 === 0 ? 0.9 : 0.3);
        const head = (x: number, speaks: boolean) => ({
            kind: "head" as const,
            atSec,
            box: { x, y: 0.2, width: 0.1, height: 0.18 },
            mouthOpen: mouth(speaks),
        });
        facts.push(head(0.15, talking.left), head(0.72, talking.right));
    }

    return { version: 1, movie: "/tmp/a.mp4", durationSec: 12, sensors: [], facts };
}

describe("two people in the picture", () => {
    test("the camera goes to the one who speaks, and waits before it goes over", () => {
        const frames = twoPeople(
            twoFacts((at) => ({ left: at < 6, right: at >= 6 })),
            0.316
        );
        const targets = followTalker(frames);
        expect(targets.get(2)).toBeCloseTo(0.2, 2);
        expect(targets.get(6)).toBeCloseTo(0.2, 2);
        expect(targets.get(10)).toBeCloseTo(0.77, 2);
    });

    test("the picture is split while both speak, or while the room laughs", () => {
        const both = twoFacts((at) => ({ left: true, right: at >= 4 && at < 8 }));
        const [split, ...more] = splitStretches(twoPeople(both, 0.316), screen);
        expect(more).toEqual([]);
        expect(split.fromSec).toBeLessThan(5);
        expect(split.toSec).toBeGreaterThan(7);
        expect(split.top.x).toBeLessThan(split.bottom.x);

        const quiet = twoFacts(() => ({ left: false, right: false }));
        expect(splitStretches(twoPeople(quiet, 0.316), screen)).toEqual([]);
        const laughing = { ...screen, reactions: [{ fromSec: 2, toSec: 5 }] };
        expect(splitStretches(twoPeople(quiet, 0.316), laughing)).toHaveLength(1);
    });

    test("a wide head and a narrow one that fit stand in the middle of what both take", () => {
        const head = (x: number, width: number) => ({
            box: { x, y: 0.2, width, height: 0.2 },
            mouthOpen: null,
            atSec: 1,
            kind: "head" as const,
        });
        const facts: FactsFile = { ...twoFacts(() => ({ left: false, right: false })), facts: [] };
        facts.facts.push(head(0.3, 0.2), head(0.55, 0.02));
        const [frame] = twoPeople(facts, 0.316);
        expect(frame.fits).toBe(true);
        // From 0.3 to 0.57: the mean of the two middles, 0.48, would cut the left one.
        expect(followTalker([frame]).get(1)).toBeCloseTo(0.435, 3);
    });

    test("each frame hears the mouths of the two seconds around it, as a search of all frames did", () => {
        const facts = twoFacts((at) => ({ left: at % 3 < 1.4, right: at % 5 > 2 }));
        facts.facts = facts.facts.filter((fact) => fact.kind !== "head" || Math.round(fact.atSec * 5) % 7 !== 3);
        const frames = twoPeople(facts, 0.316);
        const spread = (values: number[]) => {
            const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
            return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
        };

        for (const frame of frames) {
            const near = frames.filter((other) => Math.abs(other.atSec - frame.atSec) <= 1);
            expect(frame.talk.left).toBe(spread(near.map((other) => other.left.mouthOpen ?? 0)));
            expect(frame.talk.right).toBe(spread(near.map((other) => other.right.mouthOpen ?? 0)));
        }
    });

    test("two who fit into the crop are both kept in it", () => {
        const near = twoFacts(() => ({ left: false, right: false }));
        near.facts = near.facts.map((fact) =>
            fact.kind === "head" ? { ...fact, box: { ...fact.box, x: fact.box.x < 0.5 ? 0.4 : 0.52 } } : fact
        );
        const frames = twoPeople(near, 0.316);
        expect(frames.every((frame) => frame.fits)).toBe(true);
        expect(followTalker(frames).get(1)).toBeCloseTo(0.51, 2);
    });
});

describe("another camera angle of the source", () => {
    test("is taken with a cut, not travelled to", () => {
        const head = (atSec: number, x: number, width: number) => ({
            kind: "head" as const,
            atSec,
            box: { x: x - width / 2, y: 0.2, width, height: width * 1.8 },
            mouthOpen: 0.3,
        });
        const facts: FactsFile["facts"] = [];

        for (let i = 0; i < 40; i++) {
            const atSec = i * 0.2;
            facts.push(...(i < 20 ? [head(atSec, 0.52, 0.12)] : [head(atSec, 0.26, 0.07), head(atSec, 0.76, 0.06)]));
        }

        const file = { version: 1 as const, movie: "/tmp/a.mp4", durationSec: 8, sensors: [], facts };
        const keys = planCamera({ facts: file, shown: 0.316, spans: [] })?.keys ?? [];
        expect(keys).toHaveLength(2);
        expect(keys.at(1)).toMatchObject({ atUs: 4_000_000, ease: "cut" });
    });
});

describe("a switch that both being seen interrupts", () => {
    const person = (x: number) => ({
        kind: "head" as const,
        atSec: 0,
        box: { x, y: 0.2, width: 0.1, height: 0.18 },
        mouthOpen: null,
    });
    const frame = (atSec: number, left: number, right: number, fits = false): TwoFrame => ({
        atSec,
        left: person(0.15),
        right: person(0.72),
        fits,
        talk: { left, right },
    });

    test("starts to count again", () => {
        const targets = followTalker([
            frame(0, 0.5, 0),
            frame(1.3, 0, 0.5),
            frame(1.5, 0.5, 0, true),
            frame(2, 0, 0.5),
        ]);

        expect(targets.get(2)).toBeCloseTo(0.2, 2);
    });
});

describe("a short shot of the source", () => {
    test("keeps the camera on its head, and is cut to and from", () => {
        const facts: FactsFile["facts"] = Array.from({ length: 40 }, (_, i) => {
            const atSec = i * 0.2;
            const x = atSec >= 3 && atSec < 3.5 ? 0.75 : 0.15;
            return { kind: "head", atSec, box: { x, y: 0.2, width: 0.1, height: 0.18 }, mouthOpen: null };
        });
        const file = { version: 1 as const, movie: "/tmp/a.mp4", durationSec: 8, sensors: [], facts };
        const keys = planCamera({ facts: file, shown: 0.316, spans: [] })?.keys ?? [];

        expect(keys.map((key) => key.ease)).toEqual([undefined, "cut", "cut"]);
        expect(keys[1].x).toBeGreaterThan(0.6);
    });
});
