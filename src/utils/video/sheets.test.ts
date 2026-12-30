import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { byTenPercent, percentOf } from "@genesiscz/utils/progress";
import { createCanvas } from "@napi-rs/canvas";
import { composeImageGrid, MAX_SHEET_WIDTH } from "../image/grid";
import { defaultVideoSettings } from "./defaults";
import { clock, factsLine, planSheets } from "./look";

async function frame(directory: string, name: string, width: number, height: number): Promise<string> {
    const canvas = createCanvas(width, height);
    const context = canvas.getContext("2d");
    context.fillStyle = "#204060";
    context.fillRect(0, 0, width, height);
    const path = join(directory, name);
    await Bun.write(path, canvas.toBuffer("image/png"));
    return path;
}

describe("contact sheets of a screen recording", () => {
    test("a tile follows the source: a 4K display in two columns keeps half its width", async () => {
        const directory = await mkdtemp(join(tmpdir(), "sheets-"));
        const images = await Promise.all(
            [0, 1, 2, 3].map(async (index) => ({
                path: await frame(directory, `f${index}.png`, 4112, 2510),
                label: `${index}`,
            }))
        );
        const grid = await composeImageGrid({ images, output: join(directory, "sheet.png") });
        expect(grid.columns).toBe(2);
        expect(grid.rows).toBe(2);
        // 4096 / 2 columns, minus the 8 px inset: 2040 px, a scale just over 2.
        expect(grid.tileWidth).toBe(2040);
        expect(grid.scale).toBeCloseTo(2.02, 2);
        expect(grid.tileHeight).toBe(Math.round((2040 * 2510) / 4112));
    });

    test("a small frame is never scaled up", async () => {
        const directory = await mkdtemp(join(tmpdir(), "sheets-"));
        const images = [{ path: await frame(directory, "small.png", 300, 200), label: "small" }];
        const grid = await composeImageGrid({ images, output: join(directory, "sheet.png") });
        expect(grid.tileWidth).toBe(300);
        expect(grid.scale).toBe(1);
    });

    test("the frames-per-image default keeps a tile at half the source or better", () => {
        expect(defaultVideoSettings({ width: 4112 }).framesPerImage).toBe(1);
        expect(defaultVideoSettings({ width: 3200 }).framesPerImage).toBe(4);
        expect(defaultVideoSettings({ width: 2714 }).framesPerImage).toBe(8);
        expect(defaultVideoSettings({ width: 2715 }).framesPerImage).toBe(4);
        expect(defaultVideoSettings({ width: 2560 }).framesPerImage).toBe(8);
        expect(defaultVideoSettings({ width: 1920 }).framesPerImage).toBe(16);
        expect(defaultVideoSettings({ width: 1280 }).framesPerImage).toBe(32);
        expect(defaultVideoSettings({ width: 20_000 }).framesPerImage).toBe(1);
        for (const width of [4112, 3200, 2714, 2715, 2560, 1920, 1280]) {
            const { framesPerImage } = defaultVideoSettings({ width });
            const columns = Math.ceil(Math.sqrt(framesPerImage));
            expect(width / (Math.floor(MAX_SHEET_WIDTH / columns) - 8)).toBeLessThanOrEqual(2);
        }
    });
});

describe("how to look at a video", () => {
    test("the whole of any video fits in eight sheets, as dense as that allows", () => {
        expect(planSheets({ durationSec: 3, width: 1920 })).toMatchObject({ fps: 4, sheets: 1 });
        expect(planSheets({ durationSec: 21.6, width: 1920 })).toEqual({
            fps: 2,
            framesPerImage: 16,
            sheets: 3,
            everySec: 0.5,
        });
        expect(planSheets({ durationSec: 2282, width: 1280 })).toMatchObject({ fps: 0.1, everySec: 10, sheets: 8 });

        for (const durationSec of [1, 60, 600, 3600, 24 * 3600]) {
            for (const width of [430, 1920, 2560]) {
                expect(planSheets({ durationSec, width }).sheets).toBeLessThanOrEqual(8);
            }
        }
    });

    test("a widget starts a long video with its first ten minutes", () => {
        expect(defaultVideoSettings({ width: 1920, durationUs: 60_000_000 })).not.toHaveProperty("endUs");
        expect(defaultVideoSettings({ width: 1920, durationUs: 3_600_000_000 }).endUs).toBe(600_000_000);
    });

    test("times and facts read as a person writes them", () => {
        expect([0, 7.5, 59.96, 2282, 3725].map(clock)).toEqual(["0:00", "0:07.5", "1:00", "38:02", "1:02:05"]);
        const facts = { width: 1920, height: 1080, durationSec: 21.6, codec: "h264", bytes: 1024 ** 2 };
        expect(factsLine({ ...facts, fps: 59.94, hasSound: false })).toBe(
            "1920x1080, 0:21.6, 59.94 fps, h264, no sound, 1.0 MB"
        );
        expect(factsLine({ ...facts, fps: null, hasSound: true })).toBe("1920x1080, 0:21.6, h264, with sound, 1.0 MB");
    });

    test("progress is told once for each tenth of a step", () => {
        const told: string[] = [];
        const tell = byTenPercent((event) => told.push(`${event.message} ${percentOf(event)}`));

        for (let done = 0; done <= 40; done++) {
            tell({ message: "a", done, total: 40 });
        }

        tell({ message: "b", done: 0, total: 0 });
        expect(told).toHaveLength(12);
        expect(told.at(-2)).toBe("a 100");
        expect(told.at(-1)).toBe("b 0");
    });
});
