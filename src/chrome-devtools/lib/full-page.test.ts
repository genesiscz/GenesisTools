import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CdpLike } from "@genesiscz/utils/chrome-devtools/cdp-like";
import { createPngBandWriter } from "@genesiscz/utils/image/png-stream";
import { decodeImageRgba } from "@genesiscz/utils/image/raster";
import { serveTallPage } from "./__tests__/tall-page-server";
import { attach, nextLoadEvent, type Page } from "./cdp";
import { cdpLikeOf } from "./cdp-like-adapter";
import { captureFullPage, planSegments } from "./full-page";
import { type HeadlessChrome, launchHeadlessChrome } from "./headless";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HAS_CHROME = process.platform === "darwin" && existsSync(CHROME);

describe("planSegments", () => {
    test("a page of 58,584 px at scale 1 is 8 segments of at most 8,192 px that sum to its height", () => {
        const segments = planSegments({ width: 1425, height: 58_584, scale: 1 });
        expect(segments).toHaveLength(8);
        expect(segments.every((segment) => segment.height <= 8192)).toBe(true);
        expect(segments.reduce((sum, segment) => sum + segment.height, 0)).toBe(58_584);
        expect(
            segments.every(
                (segment, index) => index === 0 || segment.y === segments[index - 1].y + segments[index - 1].height
            )
        ).toBe(true);
    });

    test("at scale 2 a segment is 4,096 CSS px, which is 8,192 device px", () => {
        const segments = planSegments({ width: 1440, height: 25_000, scale: 2 });
        expect(segments[0]).toEqual({ y: 0, height: 4096 });
        expect(segments).toHaveLength(7);
        expect(segments.at(-1)).toEqual({ y: 24_576, height: 424 });
    });

    test("a page of 600 px is one segment", () => {
        expect(planSegments({ width: 800, height: 600, scale: 1 })).toEqual([{ y: 0, height: 600 }]);
    });
});

describe("captureFullPage WebP limit", () => {
    test("a page wider than a WebP image holds is refused before anything is captured", async () => {
        const sent: string[] = [];
        const cdp: CdpLike = {
            send: async (method: string) => {
                sent.push(method);
                return method === "Page.getLayoutMetrics"
                    ? { cssContentSize: { width: 20_000, height: 600 } }
                    : { result: { value: 1 } };
            },
            on: () => {},
            off: () => {},
        };
        const path = join(mkdtempSync(join(tmpdir(), "webp-wide-")), "wide.webp");
        await expect(captureFullPage(cdp, path)).rejects.toThrow("20000 x 600 px");
        expect(sent).not.toContain("Page.captureScreenshot");
        expect(existsSync(path)).toBe(false);
    });
});

describe("createPngBandWriter", () => {
    test("a failed rename leaves no temporary file and keeps the rename error", async () => {
        const dir = mkdtempSync(join(tmpdir(), "png-part-"));
        const path = join(dir, "output.png");
        mkdirSync(path);
        const writer = createPngBandWriter(2);
        await writer.append({ width: 2, height: 1, data: new Uint8ClampedArray(8) });
        await expect(writer.finish(path)).rejects.toThrow(/EISDIR|ENOTEMPTY|EEXIST|directory/);
        expect(readdirSync(dir)).toEqual(["output.png"]);
    });

    test("joins bands into one PNG, pads a narrower band with white and cuts a wider one", async () => {
        const band = (width: number, height: number, rgb: [number, number, number]) => {
            const data = new Uint8ClampedArray(width * height * 4);
            for (let i = 0; i < data.length; i += 4) {
                data.set([...rgb, 255], i);
            }

            return { width, height, data };
        };
        const writer = createPngBandWriter(4);
        await writer.append(band(4, 2, [200, 0, 0]));
        await writer.append(band(2, 1, [0, 200, 0]));
        await writer.append(band(6, 3, [0, 0, 200]));
        const path = join(mkdtempSync(join(tmpdir(), "png-bands-")), "bands.png");
        expect(await writer.finish(path)).toMatchObject({ width: 4, height: 6 });
        const decoded = await decodeImageRgba(path);
        const pixel = (x: number, y: number) => Array.from(decoded.data.subarray((y * 4 + x) * 4, (y * 4 + x) * 4 + 4));
        expect(pixel(3, 1)).toEqual([200, 0, 0, 255]);
        expect(pixel(1, 2)).toEqual([0, 200, 0, 255]);
        expect(pixel(3, 2)).toEqual([255, 255, 255, 255]);
        expect(pixel(3, 5)).toEqual([0, 0, 200, 255]);
    });
});

describe.skipIf(!HAS_CHROME)("captureFullPage in a headless browser", () => {
    let chrome: HeadlessChrome;
    let page: Page;
    let server: ReturnType<typeof serveTallPage>;
    const dir = mkdtempSync(join(tmpdir(), "full-page-"));

    beforeAll(async () => {
        server = serveTallPage();
        chrome = await launchHeadlessChrome({ extraArgs: ["--window-size=1440,900", "--hide-scrollbars"] });
        page = await attach({ port: chrome.port });
        const loaded = nextLoadEvent(page, 15_000);
        await page.navigate(server.url);
        expect(await loaded).toBe(true);
    }, 30_000);

    afterAll(async () => {
        page?.close();
        await chrome?.close();
        server?.stop();
    });

    test("a page of 25,000 px is one PNG of 25,000 px whose bands do not repeat after 16,384 px", async () => {
        const image = await captureFullPage(cdpLikeOf(page), join(dir, "tall.png"));
        expect(image).toMatchObject({ width: 1440, height: 25_000, segments: 4 });
        const decoded = await decodeImageRgba(image.path);
        expect({ width: decoded.width, height: decoded.height }).toEqual({ width: 1440, height: 25_000 });
        const pixel = (y: number) =>
            Array.from(decoded.data.subarray((y * decoded.width + 10) * 4, (y * decoded.width + 10) * 4 + 4));
        expect(pixel(16_484)).not.toEqual(pixel(100));
        expect(pixel(8_292)).not.toEqual(pixel(100));
        expect(pixel(24_990)).not.toEqual(pixel(16_484));
    }, 60_000);

    test("maxHeight cuts the page and says where", async () => {
        const image = await captureFullPage(cdpLikeOf(page), join(dir, "cut.png"), { maxHeight: 9000 });
        expect(image).toMatchObject({ height: 9000, segments: 2, cutAt: 9000 });
    }, 60_000);

    test("a WebP taller than the format holds is refused before anything is written", async () => {
        const path = join(dir, "tall.webp");
        await expect(captureFullPage(cdpLikeOf(page), path)).rejects.toThrow("16383 px");
        expect(existsSync(path)).toBe(false);
    }, 30_000);
});
