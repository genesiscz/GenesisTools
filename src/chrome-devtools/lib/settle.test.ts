import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { CdpLike } from "@genesiscz/utils/chrome-devtools/cdp-like";
import { callInPage } from "@genesiscz/utils/chrome-devtools/evaluate";
import { serveTallPage } from "./__tests__/tall-page-server";
import { attach, nextLoadEvent, type Page } from "./cdp";
import { cdpLikeOf } from "./cdp-like-adapter";
import { type HeadlessChrome, launchHeadlessChrome } from "./headless";
import { settlePage } from "./settle";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HAS_CHROME = process.platform === "darwin" && existsSync(CHROME);

function imageState() {
    const images = [...document.images];
    return {
        y: window.scrollY,
        notLoaded: images.filter((image) => !image.complete || image.naturalWidth === 0).length,
    };
}

/** A page one screen high whose scroll step takes `stepMs`, so the step that reaches the bottom can end late. */
function onePageCdp(stepMs: number): CdpLike {
    return {
        send: async (_method: string, params?: object) => {
            const expression = String((params as { expression?: string }).expression);
            const state = { x: 0, y: 0, viewport: 900, height: 900, images: 0, notLoaded: 0 };
            if (expression.includes("function scrollStep")) {
                await Bun.sleep(stepMs);
            }

            return { result: { value: expression.includes("function loadLazyRest") ? 0 : state } };
        },
        on: () => {},
        off: () => {},
    };
}

describe("settlePage timeout", () => {
    test("a step that reaches the bottom after the deadline is a timeout", async () => {
        expect((await settlePage(onePageCdp(60), { timeoutMs: 30 })).timedOut).toBe(true);
    });

    test("a pass that reaches the bottom within its budget is not", async () => {
        expect((await settlePage(onePageCdp(0), { timeoutMs: 5000 })).timedOut).toBe(false);
    });
});

describe.skipIf(!HAS_CHROME)("settlePage in a headless browser", () => {
    let chrome: HeadlessChrome;
    let page: Page;
    let server: ReturnType<typeof serveTallPage>;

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

    test("the pass loads the six lazy images and puts the scroll back where it was", async () => {
        const cdp = cdpLikeOf(page);
        await callInPage(cdp, () => window.scrollTo(0, 1000), undefined);
        expect(await callInPage(cdp, imageState, undefined)).toEqual({ y: 1000, notLoaded: 6 });
        const result = await settlePage(cdp);
        expect(result).toMatchObject({
            images: 6,
            notLoaded: 0,
            timedOut: false,
            heightBefore: 25_000,
            heightAfter: 25_000,
        });
        expect(result.steps).toBeGreaterThan(20);
        expect(await callInPage(cdp, imageState, undefined)).toEqual({ y: 1000, notLoaded: 0 });
    }, 60_000);

    test("a lazy image beside the viewport, in a clipped row no scroll reaches, is loaded too", async () => {
        const cdp = cdpLikeOf(page);
        await callInPage(
            cdp,
            (src: string) => {
                const row = document.createElement("div");
                row.style.cssText = "position:absolute;top:200px;left:0;width:400px;height:60px;overflow:hidden";
                row.innerHTML = `<div style="position:relative;left:3000px"><img loading="lazy" width="48" height="48" src="${src}"></div>`;
                document.body.prepend(row);
            },
            new URL("img/7.svg", server.url).href
        );
        expect((await callInPage(cdp, imageState, undefined)).notLoaded).toBe(1);
        expect(await settlePage(cdp, { stepPx: 6000 })).toMatchObject({ images: 7, notLoaded: 0, timedOut: false });
    }, 60_000);

    test("a timeout ends the pass as a result, not an error", async () => {
        const result = await settlePage(cdpLikeOf(page), { timeoutMs: 1 });
        expect(result.timedOut).toBe(true);
    }, 30_000);
});
