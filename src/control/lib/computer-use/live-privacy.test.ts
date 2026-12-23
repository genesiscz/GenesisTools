import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setJevSetting, unsetJevSetting } from "@genesiscz/utils/ai/evaluation/settings";
import { env } from "@genesiscz/utils/env";
import { loadCanvas } from "@genesiscz/utils/image/canvas";
import { decodeImageRgba } from "@genesiscz/utils/image/raster";
import { Storage } from "@genesiscz/utils/storage";
import { pagePrompt, readPage } from "./live-page";
import { hidePicture, hideText, requireOpenApp } from "./live-privacy";
import type { ComputerElement, ComputerState } from "./session";

const TOKEN = "sk-ant-abcdefghijklmnop1234";
const CARD = "4111 1111 1111 1111";
let home: string;
let saved: ReturnType<typeof env.testing.snapshot>;

beforeEach(() => {
    saved = env.testing.snapshot();
    home = mkdtempSync(join(tmpdir(), "live-privacy-"));
    env.testing.set("GENESIS_TOOLS_HOME", home);
});
afterEach(() => {
    env.testing.restore(saved);
    rmSync(home, { recursive: true, force: true });
});

function element(index: number, row: Partial<ComputerElement>): ComputerElement {
    return {
        ref: `r:${index}`,
        index,
        depth: 1,
        role: "AXStaticText",
        label: "",
        enabled: true,
        focused: false,
        actions: [],
        bounds: { x: 110, y: 100 + index * 40, width: 200, height: 20 },
        ...row,
    };
}

function windowWith(elements: ComputerElement[], words: Array<{ text: string; y: number }> = []): ComputerState {
    return {
        app: "Example",
        revision: "r",
        pid: 7,
        window: { index: 0, id: 1, title: "Example", x: 100, y: 100, width: 400, height: 300 },
        scope: "window",
        document: null,
        text: "",
        elements,
        page: { offset: 0, limit: 100, total: elements.length, nextOffset: null },
        observedAt: "",
        visual: {
            method: "vision-ocr",
            expiresAt: Date.now() + 30_000,
            regions: words.map(({ text, y }, id) => ({
                id: `v${id}`,
                ref: `r:visual:${id}`,
                text,
                confidence: 1,
                source: { x: 20, y, width: 600, height: 40 },
            })),
        },
        screenshot: {
            url: "file:///tmp/none.png",
            width: 800,
            height: 600,
            coordinateSpace: "image",
            scaleX: 2,
            scaleY: 2,
        },
    } as unknown as ComputerState;
}

async function white() {
    const { createCanvas } = await loadCanvas();
    const canvas = createCanvas(800, 600);
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, 800, 600);
    const bytes = canvas.toBuffer("image/png");
    return { bytes, url: "file:///tmp/none.png", pngHash: createHash("sha256").update(bytes).digest("hex") };
}

test("a token, a card number and a password reach neither the text nor the pixels", async () => {
    const state = windowWith(
        [
            element(0, { role: "AXTextField", label: "Password", value: "[secure]", secure: true }),
            element(1, { role: "AXTextField", label: "API key", value: "short-one" }),
            element(2, { label: `Your key is ${TOKEN}` }),
            element(3, { role: "AXTextField", label: "Name", value: "Alice" }),
            element(4, { label: "Invoice", value: `Paid with ${CARD}` }),
        ],
        [{ text: `drawn ${TOKEN}`, y: 500 }]
    );
    const prompt = pagePrompt({ goal: "Read the page", page: readPage(state), done: [], picture: true });
    expect(prompt).not.toContain("sk-ant");
    expect(prompt).not.toContain("4111");
    expect(prompt).not.toContain("short-one");
    expect(prompt).toContain('field "Name" = "Alice"');
    expect(prompt).toContain('field "API key" = "[hidden]"');

    const before = await white();
    const { frame, hidden } = await hidePicture(before, state);
    expect(hidden).toBe(5);
    expect(frame.pngHash).not.toBe(before.pngHash);
    const { data } = await decodeImageRgba(Buffer.from(frame.bytes));
    const light = (x: number, y: number) => data[(y * 800 + x) * 4];
    // Two pixels for each point: row 0 is at 20..420 by 0..40, the drawn token at y 500.
    expect([light(100, 20), light(100, 100), light(100, 180), light(100, 340), light(400, 520)]).toEqual([
        0, 0, 0, 0, 0,
    ]);
    expect([light(100, 260), light(700, 450)]).toEqual([255, 255]);
    // The canvas addon reads every system font when it loads.
}, 20_000);

test("a token that a limit would cut is hidden before the cut", () => {
    const state = windowWith([element(0, { label: `${"word ".repeat(30)}${TOKEN}` })]);
    expect(readPage(state).text.join()).not.toContain("sk-ant");
});

test("names, addresses, file names and commit ids stay readable", () => {
    for (const text of [
        "alice@example.com",
        "invoice-2026-12-22-acme-company-final-v2.pdf",
        "0f8fad5b-d9cb-469f-a165-70867728950e",
        "2c278ac924f0a1b2c3d4e5f60718293a4b5c6d7e",
        "CZ65 0800 0000 1920 0014 5399",
        "Order 20261222 of 14 items",
    ]) {
        expect(hideText(text)).toBe(text);
    }
});

test("a key with a known prefix is hidden, however short its parts are", () => {
    const short = ["abcdefghijklmno", "pqrstuvwxyz01"].join("-");
    for (const prefix of [
        ["sk", "proj", ""],
        ["sk", ""],
        ["glpat", ""],
        ["xoxb", ""],
    ]) {
        const key = `${prefix.join("-")}${short}`;
        expect(hideText(`Use ${key} now`)).toBe("Use [hidden] now");
        // Without a digit, and longer than the shortest long run.
        const letters = `${prefix.join("-")}${"a".repeat(15)}-${"b".repeat(18)}`;
        expect(hideText(`Use ${letters} now`)).toBe("Use [hidden] now");
    }
    expect(hideText("meeting-notes-for-the-quarter-final-v2")).toBe("meeting-notes-for-the-quarter-final-v2");
});

test("a picture without a secret is not drawn again", async () => {
    const before = await white();
    expect(await hidePicture(before, windowWith([element(0, { label: "Hello" })]))).toEqual({
        frame: before,
        hidden: 0,
    });
});

test("a private app is refused by name and by bundle, and the list is a setting", async () => {
    await expect(requireOpenApp("Passwords")).rejects.toThrow("control.privateApps");
    await expect(requireOpenApp("pid 7", "Bitwarden", "com.bitwarden.desktop")).rejects.toThrow("private app");
    await requireOpenApp("Notes", undefined);

    await setJevSetting("control.models", "subscriptions");
    await setJevSetting("control.privateApps", "Notes, Mail");
    await expect(requireOpenApp("notes")).rejects.toThrow("private app");
    await requireOpenApp("Passwords");
    await setJevSetting("control.privateApps", "");
    await requireOpenApp("notes");
    await unsetJevSetting("control.privateApps");
    await expect(requireOpenApp("Passwords")).rejects.toThrow("private app");
});

test("a card number is hidden with dashes and with fifteen digits", () => {
    for (const card of ["4111-1111-1111-1111", "378282246310005"]) {
        expect(hideText(`Card ${card}`)).toBe("Card [hidden]");
    }
});

test("a card number in each format reaches neither the prompt nor the picture", async () => {
    for (const card of ["4111-1111-1111-1111", "378282246310005"]) {
        const state = windowWith(
            [element(1, { label: "Invoice", value: `Paid with ${card}` })],
            [{ text: `Card ${card}`, y: 300 }]
        );
        const page = readPage(state);
        expect(pagePrompt({ goal: "Read the page", page, done: [], picture: true })).not.toContain(card.slice(0, 4));
        const drawn = readPage(windowWith([], [{ text: `Card ${card}`, y: 300 }]));
        expect(pagePrompt({ goal: "Read the page", page: drawn, done: [], picture: true })).not.toContain(
            card.slice(0, 4)
        );

        const before = await white();
        const { frame, hidden } = await hidePicture(before, state);
        expect(hidden).toBe(2);
        const { data } = await decodeImageRgba(Buffer.from(frame.bytes));
        const light = (x: number, y: number) => data[(y * 800 + x) * 4];
        expect([light(100, 100), light(400, 320), light(700, 450)]).toEqual([0, 0, 255]);
    }
}, 20_000);

test("saved settings that cannot be read refuse the run, because the list of private apps is in them", async () => {
    await new Storage("jev").setConfigValue("settings", { control: { privateApps: ["Notes"] }, language: 5 });
    await expect(requireOpenApp("Notes")).rejects.toThrow("language");
    await new Storage("jev").setConfigValue("settings", {});
    await requireOpenApp("Notes");
});

test("what the picture or a child text shows of a secret field stays out of the prompt", () => {
    const field = element(1, { role: "AXTextField", label: "API key", value: "short-one" });
    const state = windowWith([field], [{ text: "short-one", y: 80 }]);
    const page = readPage(state);
    expect(page.controls.map((control) => control.name)).toEqual(["API key"]);
    expect(pagePrompt({ goal: "Read the page", page, done: [], picture: false })).not.toContain("short-one");

    const child = element(2, { depth: 2, value: "short-two", bounds: field.bounds });
    const after = element(3, { label: "Save your work" });
    expect(readPage(windowWith([field, child, after])).text).toEqual(["Save your work"]);
});
