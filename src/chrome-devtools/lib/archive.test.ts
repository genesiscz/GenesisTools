import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { serveTallPage } from "./__tests__/tall-page-server";
import { type ArchiveMeta, archiveSlug, archiveUrls, pageUrl, uniqueSlug } from "./archive";
import { type HeadlessChrome, launchHeadlessChrome } from "./headless";
import * as tabs from "./tabs";
import { listTabs } from "./tabs";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HAS_CHROME = process.platform === "darwin" && existsSync(CHROME);

describe("archive slugs", () => {
    test("the host and the path in lower case, each run of other characters one hyphen", () => {
        expect(archiveSlug("https://Www.Example.com/Blog/2026/A_Post?x=1#top")).toBe(
            "www-example-com-blog-2026-a-post"
        );
        expect(archiveSlug("http://127.0.0.1:4100/")).toBe("127-0-0-1-4100");
        expect(archiveSlug("not a url")).toBe("not-a-url");
        expect(archiveSlug(`https://example.com/${"x".repeat(200)}`)).toHaveLength(80);
    });

    test("a taken slug gets -2, then -3, and stays at most 80 characters", () => {
        const taken = new Set(["example-com"]);
        expect(uniqueSlug("example-com", taken)).toBe("example-com-2");
        expect(uniqueSlug("example-com", taken)).toBe("example-com-3");
        const long = "a".repeat(80);
        const second = uniqueSlug(long, new Set([long]));
        expect(second).toHaveLength(80);
        expect(second.endsWith("-2")).toBe(true);
    });

    test("a URL without a scheme is an https page", () => {
        expect(pageUrl("example.com/a")).toBe("https://example.com/a");
        expect(pageUrl("http://example.com")).toBe("http://example.com");
    });

    test("a host with a port and no scheme is an https page too", () => {
        expect(pageUrl("localhost:3000")).toBe("https://localhost:3000");
        expect(pageUrl("example.com:8443/path")).toBe("https://example.com:8443/path");
        expect(pageUrl("about:blank")).toBe("about:blank");
    });
});

describe.skipIf(!HAS_CHROME)("archiveUrls in a headless browser", () => {
    let chrome: HeadlessChrome;
    let server: ReturnType<typeof serveTallPage>;

    beforeAll(async () => {
        server = serveTallPage();
        chrome = await launchHeadlessChrome({ extraArgs: ["--window-size=1440,900", "--hide-scrollbars"] });
    }, 30_000);

    afterAll(async () => {
        await chrome?.close();
        server?.stop();
    });

    test("one folder with five files per page, a failed page in the README, and the same tabs after the run", async () => {
        const out = mkdtempSync(join(tmpdir(), "chrome-devtools-archive-"));
        const before = await listTabs(chrome.port);
        const run = await archiveUrls({ port: chrome.port, urls: [server.url, "http://127.0.0.1:1/gone"], out });
        const after = await listTabs(chrome.port);
        expect(after.map((tab) => tab.id).sort()).toEqual(before.map((tab) => tab.id).sort());

        const [saved, failed] = run.pages;
        expect(saved.ok).toBe(true);
        expect(failed.ok).toBe(false);
        for (const name of ["page.png", "page.mhtml", "page.html", "page.txt", "meta.json"]) {
            expect(existsSync(join(saved.dir, name))).toBe(true);
        }

        const meta = SafeJSON.parse(readFileSync(join(saved.dir, "meta.json"), "utf8"), {
            strict: true,
        }) as ArchiveMeta;
        expect(meta).toMatchObject({ status: 200, height: 25_000, segments: 4, imagesNotLoaded: 0, notes: [] });
        expect(readFileSync(join(saved.dir, "page.txt"), "utf8").length).toBeGreaterThan(0);
        expect(readFileSync(join(saved.dir, "page.mhtml"), "utf8")).toContain("Content-Type: multipart/related");

        const readme = readFileSync(run.readme, "utf8");
        expect(readme).toContain(`[${saved.slug}](${saved.slug}/meta.json)`);
        expect(readme).toContain("- failed: http://127.0.0.1:1/gone");

        const again = await archiveUrls({ port: chrome.port, urls: [server.url], out, image: false });
        expect(again.pages[0]).toMatchObject({ ok: true, slug: `${saved.slug}-2` });
        expect(existsSync(join(again.pages[0].dir, "page.png"))).toBe(false);
    }, 120_000);

    test("a tab list that fails after the run started costs no page and no README", async () => {
        const out = mkdtempSync(join(tmpdir(), "chrome-devtools-archive-"));
        const real = tabs.listTabs;
        let calls = 0;
        const spy = spyOn(tabs, "listTabs").mockImplementation((port) => {
            calls++;
            return calls === 1 ? real(port) : Promise.reject(new Error("no tab list"));
        });
        try {
            const run = await archiveUrls({ port: chrome.port, urls: [server.url, server.url], out, image: false });
            expect(run.pages.map((row) => row.ok)).toEqual([true, true]);
            expect(existsSync(run.readme)).toBe(true);
            expect(calls).toBeGreaterThanOrEqual(4);
        } finally {
            spy.mockRestore();
        }
    }, 120_000);
});
