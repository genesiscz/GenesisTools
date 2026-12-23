import { expect, test } from "bun:test";
import { encodeRgbaToPng } from "@genesiscz/utils/image/raster";
import { readDrive } from "./live-contract";
import { type Grounded, isPastGoal } from "./live-grounding";
import { describePatch, landmarks, trackWindow } from "./live-tracking";
import type { ComputerState } from "./session";

const size = { width: 480, height: 160 };

/** Shapes in boxes of 100 px on white, drawn without anti-aliasing. */
async function drawn(shapes: Array<{ color: number[]; inside: (x: number, y: number) => boolean }>) {
    const data = new Uint8ClampedArray(size.width * size.height * 4).fill(255);
    for (const [index, { color, inside }] of shapes.entries()) {
        for (let y = 0; y < 100; y++) {
            for (let x = 0; x < 100; x++) {
                if (inside(x, y)) {
                    data.set([...color, 255], 4 * ((y + 30) * size.width + x + 20 + index * 150));
                }
            }
        }
    }
    const png = await encodeRgbaToPng(data, size.width, size.height);
    return landmarks(png, { url: "", ...size, coordinateSpace: "image", scaleX: 1, scaleY: 1 });
}

test("an object of a canvas is described by its colour and its outline", async () => {
    const found = await drawn([
        { color: [175, 82, 222], inside: () => true },
        { color: [0, 122, 255], inside: (x, y) => (x - 50) ** 2 + (y - 50) ** 2 < 2500 },
        { color: [255, 59, 48], inside: (x, y) => Math.abs(x - 50) <= y / 2 },
    ]);
    expect(found.map(({ patch }) => describePatch(patch))).toEqual(["purple square", "blue circle", "red triangle"]);
});

test("a flat box is no square, and an outline that fits nothing gets no name of a shape", async () => {
    const found = await drawn([
        { color: [52, 199, 89], inside: (_, y) => y < 40 },
        { color: [255, 149, 0], inside: (x, y) => x < 40 || y < 40 },
    ]);
    expect(found.map(({ patch }) => describePatch(patch))).toEqual(["green rectangle", "orange object"]);
});

test("a small circle keeps its name wherever it lies between the pixels", async () => {
    const names = await Promise.all(
        [0, 0.25, 0.5, 0.75].map(async (part) => {
            const inside = (x: number, y: number) => (x - 40 - part) ** 2 + (y - 40 - part) ** 2 < 17 ** 2;
            return describePatch((await drawn([{ color: [175, 82, 222], inside }]))[0].patch);
        })
    );
    expect(new Set(names)).toEqual(new Set(["purple circle"]));
});

test("a tracked object that is gone is not replaced by its mirror image", async () => {
    const purple = [175, 82, 222];
    const up = (x: number, y: number) => Math.abs(x - 50) <= y / 2;
    const down = (x: number, y: number) => Math.abs(x - 50) <= (99 - y) / 2;
    const circle = (part: number) => (x: number, y: number) => (x - 40 - part) ** 2 + (y - 40 - part) ** 2 < 17 ** 2;
    const plan = readDrive({ goal: "Keep clicking the shape", until: { target: { label: "Finished" } } });
    const state = {
        window: { id: 1, title: "Canvas", x: 0, y: 0, width: 480, height: 160 },
        elements: [],
    } as unknown as ComputerState;
    async function follow(before: (x: number, y: number) => boolean, after: (x: number, y: number) => boolean) {
        const [seen] = await drawn([{ color: purple, inside: before }]);
        const nothing = () => false;
        const [, now] = await drawn([
            { color: [0, 122, 255], inside: (x, y) => x < 40 && y < 40 },
            { color: purple, inside: after },
            { color: purple, inside: nothing },
        ]);
        const point = (mark: typeof seen): Grounded => ({ op: "point", description: "Click", ...mark });
        const tracker = trackWindow(state, plan, new Map([["A1", point(seen)]])).track(point(seen));
        return trackWindow(state, plan, new Map([["A1", point(now)]]), tracker).tracked;
    }
    expect(await follow(up, down)).toBeUndefined();
    expect(await follow(circle(0), circle(0.5))).toBeDefined();
});

test.each([
    ["Click the circle once", ["Click green circle, middle right"], "Click blue square, middle center", true],
    ["Click the circle once", [], "Click blue square, middle center", false],
    ["Click Battery, then Sounds", ["Click Battery"], "Click Sounds at 173 289", false],
    ["Click Battery, then Sounds", ["Click Battery", "Click Sounds"], "Click Appearance at 495 117", true],
    ["Turn the brightness up", ["Click Displays"], "Click Brightness at 200 300", false],
    ["Otevři poslední faktury", ["Click Klienti"], "Click Faktura 2026 at 200 300", false],
    ['Set the name to "Anna. Then Bob" and save', ["Set Name"], "Click Done at 1 1", false],
    ["Keep clicking the square", ["Click purple square, middle left"], "Click red dot, top left", false],
    ["Click a circle", ["Click green circle, middle right"], "Click blue square, middle center", true],
    ["Open report.pdf", ["Click Finder"], "Click Trash at 1 1", true],
    ["Klikni na kruh a na čtverec", ["Click green circle, middle right"], "Click blue square, middle center", false],
])("after %p and %p, %p is past the goal: %p", (goal, history, description, past) => {
    expect(isPastGoal(goal, history, description)).toBe(past);
});
