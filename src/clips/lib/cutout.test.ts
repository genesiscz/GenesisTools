import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addGameStill, lacksGame, makeCover, shownCover } from "./cover";
import { lookAt, looksAt, nearestKept } from "./cover-game";
import {
    type CutoutInput,
    type CutoutReading,
    chooseFrame,
    chooseMask,
    judgeCutout,
    type MaskMeasures,
} from "./cutout";
import { headInBust, makeCutout } from "./cutout-scan";
import { countSpecks } from "./cutout-specks";
import { type FactsFile, saveFacts } from "./facts";
import type { runNativeScan } from "./native-scan";
import { SIZE } from "./scenes/pictures";
import { streamerMemorySchema } from "./streamer-memory";

const reading = (over: Partial<CutoutReading> = {}): CutoutReading => ({
    atSec: 1,
    width: 0.1,
    quality: 0.4,
    sharpness: 400,
    motion: 2,
    eyesOpen: 0.3,
    ...over,
});

const mask = (over: Partial<MaskMeasures> = {}): MaskMeasures => ({
    cover: 0.6,
    softness: 3,
    faceCovered: 1,
    topTouch: 0,
    sideTouch: 0,
    neighbour: 0.98,
    ...over,
});

const input = (over: Partial<CutoutInput> = {}): CutoutInput => ({
    hasWindow: true,
    facePx: 100,
    quality: 0.4,
    masks: { balanced: mask(), subject: mask({ softness: 1.5 }) },
    agreement: 0.97,
    ...over,
});

describe("makeCutout", () => {
    const facts: FactsFile = { version: 1, movie: "/clips/streamer-a.mp4", durationSec: 10, sensors: [], facts: [] };
    const line = (atSec: number, width: number) => ({
        atSec,
        box: { x: 0.4, y: 0.2, width, height: width * 1.5 },
        quality: 0.4,
        sharpness: 400,
        motion: 2,
        eyesOpen: 0.3,
        mouthOpen: null,
        yaw: null,
    });
    const scan = (widths: number[]) => {
        const asked: Array<number | undefined> = [];
        const run: typeof runNativeScan = async (input) => {
            asked.push(input.cutout?.atSec);
            const second = input.cutout?.atSec !== undefined;
            return {
                facts: [],
                movie: { durationSec: 10, width: 1280, height: 720 },
                stats: { seconds: 1 },
                failed: [],
                cutout: {
                    readings: second ? [] : widths.map((width, index) => line(index + 1, width)),
                    masks: second
                        ? [{ ...mask(), method: "subject", path: "/clips/subject.png", mainPiece: 1, holes: 0 }]
                        : [],
                    face: second ? { facePx: 200, quality: 0.4, agreement: null } : null,
                },
            };
        };
        return { run, asked };
    };

    it("cuts the chosen frame and judges the face by its usual size", async () => {
        const large = scan([0.12, 0.13, 0.14]);
        const small = scan([0.04, 0.05, 0.14]);

        expect(await makeCutout(facts, { maxLoad: 100 }, large.run)).toMatchObject({
            verdict: "show",
            path: "/clips/subject.png",
            atSec: 3,
        });
        expect((await makeCutout(facts, { maxLoad: 100 }, small.run)).verdict).toBe("none");
        expect(large.asked).toEqual([undefined, 3]);
    });

    it("says none when the window holds no face", async () => {
        const empty = scan([]);

        expect((await makeCutout(facts, { maxLoad: 100 }, empty.run)).verdict).toBe("none");
        expect(empty.asked).toEqual([undefined]);
    });
});

describe("chooseFrame", () => {
    it("takes the sharp, still frame with open eyes over the first one", () => {
        const first = reading({ atSec: 0, sharpness: 60, motion: 30, eyesOpen: 0.08 });
        const best = reading({ atSec: 2 });

        expect(chooseFrame([first, best])?.atSec).toBe(2);
        expect(chooseFrame([])).toBeNull();
    });
});

describe("chooseMask", () => {
    it("takes the subject mask, and the person mask when the subject took the whole window or found nothing", () => {
        expect(chooseMask(input().masks)).toBe("subject");
        expect(chooseMask({ balanced: mask(), subject: mask({ cover: 0.95 }) })).toBe("balanced");
        expect(chooseMask({ balanced: mask(), subject: null })).toBe("balanced");
        expect(chooseMask({ balanced: mask({ faceCovered: 0.1 }), subject: null })).toBeNull();
    });
});

describe("judgeCutout", () => {
    it("shows a clear person", () => {
        expect(judgeCutout(input())).toMatchObject({ verdict: "show", method: "subject", reasons: [] });
    });

    it("shows a drawn figure that the person model does not see", () => {
        const masks = { balanced: mask({ cover: 0, faceCovered: 0 }), subject: mask({ cover: 0.8 }) };

        expect(judgeCutout(input({ masks, agreement: 0 })).verdict).toBe("show");
    });

    it("keeps a cut-out back when the models disagree or the outline is a haze", () => {
        expect(judgeCutout(input({ agreement: 0.42 })).verdict).toBe("poor");
        expect(judgeCutout(input({ masks: { balanced: mask({ softness: 16 }), subject: mask() } })).verdict).toBe(
            "poor"
        );
    });

    it("keeps back a head that the webcam window cuts", () => {
        const masks = { balanced: mask(), subject: mask({ topTouch: 0.6 }) };

        expect(judgeCutout(input({ masks })).verdict).toBe("poor");
    });

    it("shows nothing for a small face in a picture without a webcam window", () => {
        expect(judgeCutout(input({ hasWindow: false, facePx: 70 })).verdict).toBe("none");
        expect(judgeCutout(input({ hasWindow: false, facePx: 170 })).verdict).toBe("show");
    });

    it("says none when nobody was found", () => {
        expect(judgeCutout(input({ masks: {} }))).toMatchObject({ verdict: "none", method: null });
    });
});

describe("the head on the card", () => {
    const folder = mkdtempSync(join(tmpdir(), "clips-cover-"));
    const movie = join(folder, "movie.mp4");
    const png = join(folder, "subject.png");
    let cuts = 0;
    const cut = async (verdict: "show" | "poor") => {
        cuts += 1;
        writeFileSync(png, "picture");
        const head = { x: 0.3, y: 0.35, width: 0.4 };
        const reasons = verdict === "show" ? [] : ["The outline of the person is a haze."];
        return { verdict, method: "subject" as const, reasons, path: png, atSec: 3, head, quality: 0.6 };
    };
    const load = { maxLoad: 100 };

    afterAll(() => rmSync(folder, { recursive: true, force: true }));

    it("finds the head in the bust that the sensor cuts, also where the window ends", () => {
        const face = { x: 0.4, y: 0.3, width: 0.1, height: 0.2 };
        const whole = headInBust(face, null, 16 / 9);
        expect([whole.x, whole.y, whole.width].map((value) => Math.round(value * 1000) / 1000)).toEqual([
            0.292, 0.352, 0.417,
        ]);
        // The window begins at the face, so nothing is left of it.
        expect(headInBust(face, { x: 0.4, y: 0.2, width: 0.3, height: 0.5 }, 16 / 9).x).toBeCloseTo(0);
    });

    it("is made once, and again when the picture is gone or the movie is another one", async () => {
        writeFileSync(movie, "small");
        saveFacts({ version: 1, movie, durationSec: 10, sensors: [], facts: [] });
        const make = () => makeCover(movie, load, () => cut("show"));
        await make();
        await make();
        expect(cuts).toBe(1);
        rmSync(png);
        expect(shownCover({ movie, cover: "auto" }, null)).toBeNull();
        await make();
        writeFileSync(movie, "the better picture");
        await make();
        expect(cuts).toBe(3);
        // It starts ffmpeg and ffprobe several times, and on a busy Mac each start takes long.
    }, 20_000);

    it("gets the game beside him once, also a cut-out from before, and goes on without it", async () => {
        const game = join(folder, "game.jpg");
        let looked = 0;
        const still = async () => {
            looked += 1;
            writeFileSync(game, "game");
            return game;
        };
        const shown = () => shownCover({ movie, cover: "auto" }, null)?.game;
        expect(lacksGame(movie)).toBe(false);
        writeFileSync(movie, "with a game");
        await makeCover(movie, load, () => cut("show"), still);
        expect(shown()).toBe(game);
        expect(await addGameStill(movie, undefined, still)).toBeNull();
        expect(looked).toBe(1);
        rmSync(game);
        expect(shown()).toBeNull();
        await addGameStill(movie, undefined, async () => {
            throw new Error("no picture");
        });
        expect([shown(), lacksGame(movie)]).toEqual([null, false]);
    });

    it("shows a clear picture of the game and no menu over a blur, and counts the snow on a person", () => {
        const whole = { x: 0, y: 0, width: 1, height: 1 };
        const picture = (light: (x: number, y: number) => number) =>
            Uint8Array.from({ length: SIZE.width * SIZE.height }, (_, at) =>
                light(at % SIZE.width, Math.floor(at / SIZE.width))
            );
        const clear = lookAt(
            picture((x, y) => (((x >> 2) + (y >> 2)) % 2 ? 130 : 90)),
            whole
        );
        const blur = lookAt(
            picture((x) => (x / SIZE.width) * 255),
            whole
        );
        const night = lookAt(
            picture((x, y) => (((x >> 2) + (y >> 2)) % 2 ? 26 : 8)),
            whole
        );
        expect(clear.shows).toBeGreaterThan(0.9);
        expect(blur.shows).toBe(0);
        expect(night.shows).toBeLessThan(0.2);
        expect(night.light).toBeLessThan(20);

        const width = 60;
        const coat = new Uint8Array(width * 60 * 2).map((_, at) => (at % 2 ? 255 : 20));
        const dot = (x: number, y: number) => {
            for (const at of [0, 1, width, width + 1]) {
                coat[(y * width + x + at) * 2] = 240;
            }
        };
        expect(countSpecks(coat, width)).toBe(0);
        dot(12, 12);
        dot(40, 30);
        // At the edge of the cut-out nobody can say what stands around it.
        dot(1, 50);
        expect(countSpecks(coat, width)).toBe(2);
    });

    it("asks the person first, then the streamer, then the check", async () => {
        const never = streamerMemorySchema.parse({ version: 1, slug: "streamer-a", cutout: "never" });
        const isPoster = (cover: "auto" | "poster" | "cutout", streamer: typeof never | null = null) =>
            shownCover({ movie, cover }, streamer)?.poster;
        expect(isPoster("auto")).toBe(false);
        expect(isPoster("poster")).toBe(true);
        expect(isPoster("auto", never)).toBe(true);
        writeFileSync(movie, "a hazy one");
        await makeCover(movie, load, () => cut("poor"));
        // Held back, and still there to be taken.
        expect(isPoster("auto")).toBe(true);
        expect(isPoster("cutout")).toBe(false);
        expect(isPoster("cutout", never)).toBe(false);
    });
});

it("the pictures of the game come from what still plays in the clip", () => {
    const span = { fromSec: 0, toSec: 30 };
    const kept = [
        { fromSec: 0, toSec: 10 },
        { fromSec: 20, toSec: 30 },
    ];
    expect([nearestKept(kept, span, 12), nearestKept(kept, span, 5), nearestKept([], span, 5)]).toEqual([10, 5, null]);
    expect(looksAt(kept, span, 10)).toEqual([9.85, 10, 10]);
    expect(looksAt(kept, span, 20)).toEqual([20, 20, 20.15]);
});
