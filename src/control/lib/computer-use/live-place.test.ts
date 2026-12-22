import { expect, test } from "bun:test";
import { loadCanvas } from "@genesiscz/utils/image/canvas";
import { type PlacePicture, samePlace } from "./live-place";

async function picture({ title = "#eee", square = 200, caret = false, width = 1000 } = {}): Promise<PlacePicture> {
    const { createCanvas } = await loadCanvas();
    const canvas = createCanvas(width, 800);
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, 800);
    context.fillStyle = title;
    context.fillRect(0, 0, width, 56);
    context.fillStyle = "#a0f";
    context.fillRect(square, 400, 60, 60);
    if (caret) {
        context.fillStyle = "#000";
        context.fillRect(215, 420, 1, 28);
    }
    return { bytes: canvas.toBuffer("image/png"), width, height: 800, scale: 2 };
}

const onSquare = { x: 0.23, y: 0.54 };

test("a place stays the same when the window changes somewhere else", async () => {
    const before = await picture();
    expect(await samePlace(before, await picture({ title: "#999" }), onSquare)).toBe(true);
    expect(await samePlace(before, await picture({ caret: true }), onSquare)).toBe(true);
    expect(await samePlace(before, await picture({ title: "#999" }), { x: 0.5, y: 0.01 })).toBe(false);
});

test("a thing that moved, came or went, and a window of another size are not the same place", async () => {
    const before = await picture();
    expect(await samePlace(before, await picture({ square: 206 }), onSquare)).toBe(false);
    expect(await samePlace(before, await picture({ square: 600 }), onSquare)).toBe(false);
    expect(await samePlace(before, await picture({ square: 600 }), { x: 0.63, y: 0.54 })).toBe(false);
    expect(await samePlace(before, await picture({ width: 1010 }), onSquare)).toBe(false);
});
