import { describe, expect, it } from "bun:test";
import { rowFiles } from "../../../../scripts/recorder/write-tables";
import { FRAME_FORMATS, formatNamed, formatOfAspect } from ".";

describe("frame formats", () => {
    it("names each row after its file", () => {
        expect(FRAME_FORMATS.map((row) => row.id).sort()).toEqual(rowFiles(import.meta.dir).sort());
    });

    it("renders a preview at half size, in the shape it names", () => {
        for (const { aspect, full, draft } of FRAME_FORMATS) {
            const [wide, high] = aspect.split(":").map(Number);

            expect(full.width * high).toBe(full.height * wide);
            expect([draft.width * 2, draft.height * 2]).toEqual([full.width, full.height]);
        }
    });

    it("puts a note inside the safe part of the canvas", () => {
        for (const { safe, noteAt } of FRAME_FORMATS) {
            expect(noteAt.x).toBeGreaterThanOrEqual(safe.x);
            expect(noteAt.x).toBeLessThanOrEqual(safe.x + safe.width);
            expect(noteAt.y).toBeGreaterThanOrEqual(safe.y);
            expect(noteAt.y).toBeLessThanOrEqual(safe.y + safe.height);
        }
    });

    it("is found by id and by canvas shape", () => {
        expect(formatNamed("9x16").full).toEqual({ width: 1080, height: 1920 });
        expect(formatOfAspect("1:1")?.id).toBe("1x1");
        expect(formatOfAspect("source")).toBeUndefined();
        expect(() => formatNamed("4x3")).toThrow("The formats are 16x9, 9x16, 1x1");
    });
});
