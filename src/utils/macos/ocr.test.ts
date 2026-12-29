import { describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DarwinKit, getDarwinKit } from "./darwinkit";
import { DEFAULT_OCR_TILE_PX, mergeRegionOcrResults, mergeTiledOcrResults, planOcrTiles, recognizeText } from "./ocr";
import { boxesHolding, changedLines, frameBoxes, matchingBoxes, type OcrBox, padBox, pixelBox } from "./ocr-boxes";

describe("image reader recovery", () => {
    // The recovery starts a second DarwinKit process, and its binary runs only on macOS.
    it.skipIf(process.platform !== "darwin")(
        "shares one OCR-only recovery helper, preserves unrelated calls and retires it after its last read",
        async () => {
            const shared = getDarwinKit();
            const imageError = new Error(
                "The operation couldn’t be completed. (TextRecognition.CRImageReaderError error 1.)"
            );
            const answer = { text: "Demo header", blocks: [] };
            const seen: DarwinKit[] = [];
            const closed: DarwinKit[] = [];
            let fail = false;
            let poisonShared = false;
            let releaseHeld: () => void = () => {};
            let heldStarted: () => void = () => {};
            const started = new Promise<void>((resolve) => {
                heldStarted = resolve;
            });
            const held = new Promise<void>((resolve) => {
                releaseHeld = resolve;
            });
            type NativeCall = DarwinKit["call"];
            // The native call is generic over its method name; this fake implements just the two methods used here.
            const fakeCall = async function (this: DarwinKit, method: string, params: unknown) {
                if (method === "system.capabilities") {
                    await held;
                    return { version: "test", os: "test", arch: "unknown", methods: {} };
                }

                if (method !== "vision.ocr" || !params || typeof params !== "object" || !("path" in params)) {
                    throw new Error(`Unexpected native call: ${method}`);
                }

                seen.push(this);

                if ((this === shared && poisonShared) || fail) {
                    throw imageError;
                }

                if (params.path === "held.png") {
                    heldStarted();
                    await held;
                }

                if (params.path === "unrelated.png") {
                    throw new Error("file does not exist");
                }

                return answer;
            };
            const call = spyOn(DarwinKit.prototype, "call").mockImplementation(fakeCall as NativeCall);
            const close = spyOn(DarwinKit.prototype, "close").mockImplementation(async function (this: DarwinKit) {
                closed.push(this);
            });
            try {
                const unrelated = shared.system.capabilities();
                const options = { level: "fast" as const, languages: ["en-US"], timeoutMs: 1234 };
                expect(await recognizeText("normal.png", options)).toEqual(answer);
                expect(seen).toEqual([shared]);
                await expect(recognizeText("unrelated.png", options)).rejects.toThrow("file does not exist");
                expect(closed).toHaveLength(0);
                poisonShared = true;
                expect(
                    await Promise.all([recognizeText("first.png", options), recognizeText("second.png", options)])
                ).toEqual([answer, answer]);
                expect(new Set(seen.filter((client) => client !== shared)).size).toBe(1);
                expect(call.mock.calls.at(-1)?.[2]).toEqual({ timeout: 1234 });
                expect(closed).toHaveLength(0);
                const firstRecovery = seen.at(-1);
                if (!firstRecovery) {
                    throw new Error("Recovery did not call a client");
                }

                await recognizeText("next.png", options);
                expect(seen.at(-1)).toBe(firstRecovery);
                await expect(recognizeText("unrelated.png", options)).rejects.toThrow("file does not exist");
                expect(closed).toHaveLength(0);

                const pending = recognizeText("held.png", options);
                await started;
                fail = true;
                await expect(recognizeText("broken.png", options)).rejects.toThrow(imageError.message);
                expect(closed).not.toContain(firstRecovery);
                expect(closed).not.toContain(shared);
                fail = false;
                releaseHeld();
                expect(await pending).toEqual(answer);
                expect(await unrelated).toMatchObject({ version: "test" });
                expect(closed).toContain(firstRecovery);
                expect(closed).not.toContain(shared);
                // The failed second attempt retires its helper as well; the next test starts without a cached fake.
                expect(new Set(seen.filter((client) => client !== shared)).size).toBe(2);
                expect(seen.filter((client) => client !== shared)).toHaveLength(7);
            } finally {
                releaseHeld();
                call.mockRestore();
                close.mockRestore();
            }
        }
    );
});

describe("a helper that hangs", () => {
    it.skipIf(process.platform !== "darwin")("is not asked again: the next read goes to a new helper", async () => {
        const shared = getDarwinKit();
        const seen: DarwinKit[] = [];
        const answer = { text: "Demo header", blocks: [] };
        let isPoisoned = false;
        const fakeCall = async function (this: DarwinKit) {
            seen.push(this);

            if (isPoisoned) {
                throw new Error("(TextRecognition.CRImageReaderError error 1.)");
            }

            if (this === shared) {
                throw new Error("Request vision.ocr timed out after 20000ms");
            }

            return answer;
        };
        const call = spyOn(DarwinKit.prototype, "call").mockImplementation(fakeCall as DarwinKit["call"]);
        const close = spyOn(DarwinKit.prototype, "close").mockImplementation(async () => {});
        try {
            const options = { level: "fast" as const, languages: ["en-US"] };
            await expect(recognizeText("frame.png", options)).rejects.toThrow("timed out after");
            expect(await recognizeText("frame.png", options)).toEqual(answer);
            expect(seen.map((client) => client === shared)).toEqual([true, false]);
            // Two failed reads retire the new helper too, so the next test starts without this fake.
            isPoisoned = true;
            await expect(recognizeText("frame.png", options)).rejects.toThrow("CRImageReaderError");
        } finally {
            call.mockRestore();
            close.mockRestore();
        }
    });
});

describe("region tiles", () => {
    it.skipIf(process.platform !== "darwin")(
        "reads the planned regions of the original image with correction off, without an empty fast retry",
        async () => {
            const image = join(mkdtempSync(join(tmpdir(), "ocr-region-")), "frame.bmp");
            const bitmap = Buffer.alloc(62);
            bitmap.write("BM");
            bitmap.writeUInt32LE(62, 2);
            bitmap.writeUInt32LE(54, 10);
            bitmap.writeUInt32LE(40, 14);
            bitmap.writeInt32LE(2, 18);
            bitmap.writeInt32LE(1, 22);
            bitmap.writeUInt16LE(1, 26);
            bitmap.writeUInt16LE(24, 28);
            writeFileSync(image, bitmap);
            const native = spyOn(getDarwinKit().vision, "ocr").mockResolvedValue({ text: "", blocks: [] });
            try {
                expect(await recognizeText(image, { read: "tiles", tilePx: 1, languages: ["en-US"] })).toEqual({
                    text: "",
                    blocks: [],
                });
                expect(native).toHaveBeenCalledTimes(2);
                expect(native.mock.calls.map(([request]) => request)).toEqual([
                    {
                        path: image,
                        languages: ["en-US"],
                        level: "accurate",
                        region: { x: 0, y: 0, width: 0.53, height: 1 },
                        language_correction: false,
                    },
                    {
                        path: image,
                        languages: ["en-US"],
                        level: "accurate",
                        region: { x: 0.47, y: 0, width: 0.53, height: 1 },
                        language_correction: false,
                    },
                ]);
                native.mockClear();
                await recognizeText(image, { read: "frame", fastFallback: false });
                expect(native).toHaveBeenCalledWith(
                    { path: image, languages: ["en-US"], level: "accurate" },
                    undefined
                );
            } finally {
                native.mockRestore();
            }
        }
    );

    it("reads a grid of tiles at most tilePx on a side, top row first, each reaching past its inner edges", () => {
        const ultrawide = planOcrTiles({ width: 2880, height: 1205 });
        expect(ultrawide).toHaveLength(6);
        expect(ultrawide[0]).toEqual({ x: 0, y: 0.47, width: 1 / 3 + 0.03, height: 0.53 });
        expect(ultrawide[5].x).toBeCloseTo(2 / 3 - 0.03);
        expect(ultrawide[5].y).toBe(0);
        expect(planOcrTiles({ width: 2560, height: 1440 })).toHaveLength(6);
        expect(planOcrTiles({ width: 2880, height: 1205 }, 720)).toHaveLength(8);
        expect(planOcrTiles({ width: 800, height: 600 })).toEqual([{ x: 0, y: 0, width: 1, height: 1 }]);
        for (const size of [
            { width: 2880, height: 1861 },
            { width: 1440, height: 2560 },
        ]) {
            for (const tile of planOcrTiles(size)) {
                expect(tile.width * size.width).toBeLessThanOrEqual(DEFAULT_OCR_TILE_PX + 0.06 * size.width);
                expect(tile.height * size.height).toBeLessThanOrEqual(DEFAULT_OCR_TILE_PX + 0.06 * size.height);
            }
        }
    });

    it("a tilePx of 0, below 1 or not finite plans the default grid instead of looping forever or reading nothing", () => {
        const size = { width: 2880, height: 1205 };
        const standard = planOcrTiles(size);

        for (const bad of [Number.POSITIVE_INFINITY, 0, 0.5, -960, Number.NaN]) {
            expect(planOcrTiles(size, bad)).toEqual(standard);
        }
    });

    it("keeps the whole line when a seam tile read only a cut piece of it, in either order", () => {
        const whole = {
            text: "Monitor event: dialog open",
            confidence: 0.6,
            bounds: { x: 0.3, y: 0.5, width: 0.3, height: 0.02 },
        };
        const piece = { text: "event: dia", confidence: 1, bounds: { x: 0.45, y: 0.5, width: 0.08, height: 0.02 } };
        for (const parts of [
            [[piece], [whole]],
            [[whole], [piece]],
        ]) {
            const merged = mergeRegionOcrResults(parts.map((blocks) => ({ text: "", blocks })));
            expect(merged.blocks).toEqual([whole]);
        }
        const elsewhere = { ...piece, bounds: { ...piece.bounds, y: 0.2 } };
        expect(mergeRegionOcrResults([{ text: "", blocks: [whole, elsewhere] }]).blocks).toHaveLength(2);
    });

    it("preserves full-image bounds and repeated text elsewhere, deduplicating only spatially overlapping lines", () => {
        const left = { text: "Seam line", confidence: 0.8, bounds: { x: 0.48, y: 0.7, width: 0.04, height: 0.02 } };
        const duplicate = { ...left, text: "seam  line", confidence: 0.9 };
        const elsewhere = { ...left, bounds: { ...left.bounds, y: 0.3 } };
        const merged = mergeRegionOcrResults([
            { text: left.text, blocks: [left] },
            { text: "seam  line\nSeam line", blocks: [duplicate, elsewhere] },
        ]);
        expect(merged.blocks).toEqual([duplicate, elsewhere]);
        expect(merged.blocks[0].bounds).toEqual(left.bounds);
        expect(merged.text).toBe("seam  line\nSeam line");
        expect(mergeRegionOcrResults([])).toEqual({ text: "", blocks: [] });
    });

    it("folds each block's text once, and a replaced block's longer text is what later pieces are compared with", () => {
        const at = { x: 0.1, y: 0.5, width: 0.3, height: 0.02 };
        const blocks = Array.from({ length: 40 }, (_, index) => ({
            text: `Line ${index}`,
            confidence: 0.9,
            bounds: { ...at, y: index / 50 },
        }));
        const normalize = spyOn(String.prototype, "normalize");

        try {
            mergeRegionOcrResults([{ text: "", blocks }]);
            expect(normalize).toHaveBeenCalledTimes(blocks.length);
        } finally {
            normalize.mockRestore();
        }

        const short = { text: "Seam", confidence: 0.9, bounds: at };
        const whole = { ...short, text: "Seam line here" };
        const tail = { ...short, text: "line here" };
        expect(mergeRegionOcrResults([{ text: "", blocks: [short, whole, tail] }]).blocks).toEqual([whole]);
    });
});

describe("mergeTiledOcrResults", () => {
    it("merges text and re-maps block y from tile-normalized to full-image coords", () => {
        const merged = mergeTiledOcrResults(
            [
                {
                    top: 0,
                    tileHeight: 5000,
                    result: {
                        text: "top line",
                        blocks: [
                            {
                                text: "top line",
                                confidence: 1,
                                bounds: { x: 0.1, y: 0.9, width: 0.2, height: 0.05 },
                            },
                        ],
                    },
                },
                {
                    top: 5000,
                    tileHeight: 2562,
                    result: {
                        text: "bottom line",
                        blocks: [
                            {
                                text: "bottom line",
                                confidence: 1,
                                bounds: { x: 0.1, y: 0.8, width: 0.2, height: 0.04 },
                            },
                        ],
                    },
                },
            ],
            12562
        );

        expect(merged.text).toBe("top line\nbottom line");
        expect(merged.blocks).toHaveLength(2);

        const topBlock = merged.blocks[0];
        const bottomBlock = merged.blocks[1];

        // bottom-left origin: top tile sits at the TOP of the image, so its
        // base is high above the image bottom — block y must include that offset.
        const topTileBottom = (12562 - 0 - 5000) / 12562;
        expect(topBlock.bounds.y).toBeCloseTo(topTileBottom + 0.9 * (5000 / 12562), 5);
        expect(topBlock.bounds.height).toBeCloseTo(0.05 * (5000 / 12562), 5);

        const bottomTileBottom = (12562 - 5000 - 2562) / 12562;
        expect(bottomBlock.bounds.y).toBeCloseTo(bottomTileBottom + 0.8 * (2562 / 12562), 5);
        expect(bottomBlock.bounds.height).toBeCloseTo(0.04 * (2562 / 12562), 5);
    });
});

describe("OCR boxes in frame pixels", () => {
    const size = { width: 1000, height: 500 };
    const line = (text: string, x: number, y: number, width = 200, height = 20): OcrBox => ({
        text,
        confidence: 1,
        x,
        y,
        width,
        height,
    });

    it("turns Vision's bottom-left normalized bounds (numbers or strings) into top-left pixels", () => {
        expect(pixelBox({ x: 0.1, y: 0.9, width: 0.2, height: 0.05 }, size)).toEqual({
            x: 100,
            y: 25,
            width: 200,
            height: 25,
        });
        expect(pixelBox({ x: "0.5", y: "0", width: "0.6", height: "0.1" }, size)).toEqual({
            x: 500,
            y: 450,
            width: 500,
            height: 50,
        });
    });

    it("joins lines under each other into a block and keeps a far line apart", () => {
        const boxes = frameBoxes(
            [
                { text: "Účtování 2.0", confidence: 1, bounds: { x: 0.1, y: 0.9, width: 0.2, height: 0.04 } },
                { text: "Novák: pohoda", confidence: 0.5, bounds: { x: 0.1, y: 0.85, width: 0.15, height: 0.04 } },
                { text: "16:31", confidence: 1, bounds: { x: 0.8, y: 0.1, width: 0.05, height: 0.04 } },
                { text: " ", confidence: 1, bounds: { x: 0, y: 0, width: 0.1, height: 0.1 } },
            ],
            size
        );

        expect(boxes.lines).toHaveLength(3);
        expect(boxes.blocks.map((block) => [block.text, block.confidence])).toEqual([
            ["Účtování 2.0\nNovák: pohoda", 0.5],
            ["16:31", 1],
        ]);
        expect(boxes.blocks[0]).toMatchObject({ x: 100, y: 30, width: 200 });
    });

    it("matches without case or diacritics, and a block holds its matched line", () => {
        const lines = [line("Účtování 2.0 - Nacenění", 10, 10), line("Novák", 10, 32), line("Sprint", 600, 400)];
        const blocks = frameBoxes([], size).blocks.concat([{ ...line("block", 0, 0, 300, 60) }]);

        expect(matchingBoxes(lines, "uctovani").map((box) => box.text)).toEqual(["Účtování 2.0 - Nacenění"]);
        expect(matchingBoxes(lines, "  ")).toEqual([]);
        expect(boxesHolding(blocks, matchingBoxes(lines, "novak"))).toHaveLength(1);
        expect(boxesHolding(blocks, matchingBoxes(lines, "sprint"))).toHaveLength(0);
    });

    it("a line Vision read a little differently in the same place is not a change; a new line and a moved new text are", () => {
        const before = [line("Quick views", 60, 240), line("Chat", 60, 280)];
        const after = [
            line("OuIck VewS", 61, 241),
            line("Chat", 400, 100),
            line("Task 3", 740, 259),
            line("Quick reviews", 600, 400),
        ];

        expect(changedLines(before, after).map((box) => box.text)).toEqual(["Task 3", "Quick reviews"]);
        expect(changedLines(undefined, after)).toHaveLength(4);
    });

    it("pads a box and keeps it inside the frame", () => {
        expect(padBox({ x: 5, y: 490, width: 100, height: 8 }, 12, size)).toEqual({
            x: 0,
            y: 478,
            width: 117,
            height: 22,
        });
    });
});
