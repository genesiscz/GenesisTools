import { describe, expect, test } from "bun:test";
import { punchIn } from "./effects/punch-in";
import type { FactsFile } from "./facts";
import { valueReader } from "./params";
import { contextWith } from "./test-facts";
import { bannerLayers, wideBanners } from "./wide-banner";

const span = {
    kind: "stack" as const,
    fromSec: 0,
    toSec: 30,
    seam: 0.41,
    webcam: { x: 0.67, y: 0.75, width: 0.19, height: 0.25 },
    game: { x: 0.137, y: 0, width: 0.536, height: 1 },
};
const screen = { source: { width: 1920, height: 1080 }, canvas: { width: 1080, height: 1920 } };
const text = (atSec: number, x: number, width: number, height = 0.2) => ({
    kind: "screen-text" as const,
    atSec,
    box: { x, y: 0.26, width, height },
    text: "WINNER",
});
const factsOfTexts = (...facts: FactsFile["facts"]): FactsFile => ({
    version: 1,
    movie: "/tmp/a.mp4",
    durationSec: 30,
    sensors: [],
    facts,
});

describe("a wide banner in the game half", () => {
    test("is shown whole while it is on screen, over the height it had", () => {
        const [strip, ...more] = wideBanners({
            facts: factsOfTexts(text(23, 0.26, 0.48), text(24, 0.26, 0.48)),
            span,
            ...screen,
        });
        expect(more).toEqual([]);
        expect(strip).toMatchObject({ fromSec: 23, toSec: 25 });
        expect(strip.crop.x).toBeLessThanOrEqual(0.26);
        expect(strip.crop.x + strip.crop.width).toBeGreaterThanOrEqual(0.74);
        expect(strip.y).toBeGreaterThan(span.seam);
        expect(strip.y).toBeLessThan(1);
    });

    test("stays as long as one reading says the text stood, inside its own scene", () => {
        const facts = factsOfTexts({ ...text(23, 0.26, 0.48), toSec: 29 });
        expect(wideBanners({ facts, span, ...screen })).toMatchObject([{ fromSec: 23, toSec: 30 }]);
        const later = { ...span, fromSec: 25 };
        expect(wideBanners({ facts, span: later, ...screen })).toMatchObject([{ fromSec: 25, toSec: 30 }]);
    });

    test("becomes a layer over the game half for the same time", () => {
        const facts = factsOfTexts(text(23, 0.26, 0.48));
        expect(bannerLayers({ facts, span, ...screen })).toMatchObject([
            { op: "layerAdd", name: "Banner", startUs: 23_000_000, endUs: 24_000_000 },
        ]);
    });

    test("leaves alone text that the crop keeps, names, HUD labels and side lists", () => {
        const facts = factsOfTexts(text(1, 0.3, 0.3), text(2, 0.26, 0.48, 0.03), text(3, 0.0, 0.1), text(4, 0.0, 0.3));
        expect(wideBanners({ facts, span, ...screen })).toEqual([]);
    });
});

describe("a zoom on the whole canvas", () => {
    const shout = Array.from({ length: 120 }, (_, i) => ({
        kind: "loudness" as const,
        atSec: i * 0.25,
        z: i >= 40 && i < 46 ? 6 : 0,
    }));
    const head = {
        kind: "head" as const,
        atSec: 10,
        box: { x: 0.72, y: 0.8, width: 0.08, height: 0.14 },
        mouthOpen: 0.2,
    };
    const context = contextWith({ layout: [span], ...screen });

    test("is not made while a wide banner stands, because it would cut its ends", () => {
        const banner = { ...text(9, 0.26, 0.48), toSec: 20 };
        // On the face it stays in the camera's part and cuts nothing. Somebody who points at the game zooms the picture.
        const toGame = contextWith({
            ...context,
            values: valueReader((id) => (id === "punch-in" ? [{ target: { x: 0.5, y: 0.7 } }] : [])),
        });
        expect(punchIn.propose(factsOfTexts(...shout, head, banner), context)).toHaveLength(1);
        expect(punchIn.propose(factsOfTexts(...shout, head), toGame)).toHaveLength(1);
        expect(punchIn.propose(factsOfTexts(...shout, head, banner), toGame)).toEqual([]);
    });
});

describe("a tall text", () => {
    test("gets a strip that stays in the game half, or none", () => {
        const half = { ...span, seam: 0.5, game: { x: 0.3, y: 0, width: 0.45, height: 1 } };
        const facts = factsOfTexts(text(23, 0.25, 0.3, 0.6));
        const tall = (strip: { crop: { width: number; height: number } }) =>
            ((strip.crop.height * 1080) / (strip.crop.width * 1920)) * (1080 / 1920);

        for (const strip of wideBanners({ facts, span: half, ...screen })) {
            expect(strip.y - tall(strip) / 2).toBeGreaterThanOrEqual(0.5 - 0.001);
            expect(strip.y + tall(strip) / 2).toBeLessThanOrEqual(1.001);
            expect(strip.crop.x).toBeLessThanOrEqual(0.25);
            expect(strip.crop.x + strip.crop.width).toBeGreaterThanOrEqual(0.55);
        }

        expect(wideBanners({ facts, span: half, ...screen })).toHaveLength(1);
    });
});
