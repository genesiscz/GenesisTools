import { describe, expect, test } from "bun:test";
import { detectImageFormat } from "./detect-format";
import { encodeWebp, isWebpOfSize, WEBP_LOWEST_QUALITY } from "./webp";

function bytes(...values: number[]): Buffer {
    return Buffer.from(values);
}

describe("detectImageFormat", () => {
    test("PNG signature", () => {
        expect(detectImageFormat(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0))).toEqual({
            mime: "image/png",
            ext: "png",
        });
    });

    test("JPEG signature", () => {
        expect(detectImageFormat(bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0))).toEqual({
            mime: "image/jpeg",
            ext: "jpg",
        });
    });

    test("GIF signature", () => {
        expect(detectImageFormat(Buffer.from(`GIF89a${"\0".repeat(6)}`, "ascii"))).toEqual({
            mime: "image/gif",
            ext: "gif",
        });
    });

    test("WEBP signature (RIFF....WEBP)", () => {
        expect(detectImageFormat(Buffer.from("RIFF\0\0\0\0WEBP", "ascii"))).toEqual({
            mime: "image/webp",
            ext: "webp",
        });
    });

    test("BMP signature", () => {
        expect(detectImageFormat(Buffer.from(`BM${"\0".repeat(10)}`, "ascii"))).toEqual({
            mime: "image/bmp",
            ext: "bmp",
        });
    });

    test("an unknown signature is no image, never a guessed PNG", () => {
        expect(detectImageFormat(bytes(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12))).toBeNull();
        expect(detectImageFormat(Buffer.from("#!/bin/sh\necho hi\n", "ascii"))).toBeNull();
    });

    test("a buffer too short to carry any signature is no image either", () => {
        expect(detectImageFormat(bytes(1, 2, 3))).toBeNull();
    });
});

describe("encodeWebp", () => {
    /** A cwebp whose file grows by 1,000 bytes for each step of quality. */
    const bytesAt = async ({ quality }: { quality: number }): Promise<Uint8Array> => new Uint8Array(quality * 1000);

    test("the asked quality in one run when its file fits", async () => {
        const qualities: number[] = [];

        const encoded = await encodeWebp({
            source: "frame.jpg",
            quality: 80,
            maxBytes: 200_000,
            run: async (input) => {
                qualities.push(input.quality);
                return bytesAt(input);
            },
        });

        expect(encoded).toMatchObject({ quality: 80, over: false, encodes: 1 });
        expect(qualities).toEqual([80]);
    });

    test("the highest quality whose file fits when the asked one is over the ceiling", async () => {
        const encoded = await encodeWebp({ source: "frame.jpg", quality: 80, maxBytes: 43_500, run: bytesAt });

        expect(encoded).toMatchObject({ quality: 43, over: false });
        expect(encoded.data.length).toBe(43_000);
    });

    test("the lowest quality, marked over, when no quality fits", async () => {
        const encoded = await encodeWebp({ source: "frame.jpg", quality: 80, maxBytes: 5_000, run: bytesAt });

        expect(encoded).toMatchObject({ quality: WEBP_LOWEST_QUALITY, over: true, encodes: 2 });
    });
});

describe("isWebpOfSize", () => {
    test("a whole WebP of exactly that size in pixels, and nothing else", () => {
        const webp = Buffer.alloc(30);
        webp.write("RIFF", 0, "ascii");
        webp.writeUInt32LE(22, 4);
        webp.write("WEBP", 8, "ascii");
        webp.write("VP8X", 12, "ascii");
        webp.writeUInt32LE(10, 16);
        webp.writeUIntLE(2879, 24, 3);
        webp.writeUIntLE(1860, 27, 3);

        // A header alone holds no picture: the frame pass would remove the capture it stands for.
        expect(isWebpOfSize(webp, { width: 2880, height: 1861 })).toBe(false);

        const picture = Buffer.alloc(18);
        picture.write("VP8 ", 0, "ascii");
        picture.writeUInt32LE(10, 4);
        const whole = Buffer.concat([webp, picture]);
        whole.writeUInt32LE(whole.length - 8, 4);

        expect(isWebpOfSize(whole, { width: 2880, height: 1861 })).toBe(true);
        expect(isWebpOfSize(whole, { width: 2560, height: 1861 })).toBe(false);
        expect(isWebpOfSize(webp.subarray(0, 24), { width: 2880, height: 1861 })).toBe(false);
        expect(isWebpOfSize(bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0), { width: 1, height: 1 })).toBe(
            false
        );
    });
});
