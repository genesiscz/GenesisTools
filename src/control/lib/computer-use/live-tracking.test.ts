import { expect, test } from "bun:test";
import { encodeRgbaToPng } from "@genesiscz/utils/image/raster";
import { describePatch, landmarks } from "./live-tracking";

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
