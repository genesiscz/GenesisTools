/**
 * One RGBA PNG of any height from bands given top to bottom, through one streaming deflate. It holds one band and the
 * compressed output, never the whole raw image: a page of 1425 x 58,584 px is 334 MB of RGBA, more than one canvas
 * should hold. Rows use the PNG "Up" filter, which turns the flat areas of a screenshot into runs of zeros.
 */
import { Buffer } from "node:buffer";
import { once } from "node:events";
import { rename, rm, writeFile } from "node:fs/promises";
import { crc32, createDeflate } from "node:zlib";
import { logger } from "@genesiscz/utils/logger";
import type { DecodedRgba } from "./raster";

const { log } = logger.scoped("image:png-stream");

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IDAT_BYTES = 1 << 20;
const FILTER_UP = 2;
const COLOR_RGBA = 6;

export interface PngBandWriter {
    /** Adds the band's rows below the rows before it. A narrower band is padded with white, a wider one is cut. */
    append(band: DecodedRgba): Promise<void>;
    /** Writes the PNG to `path` through a temporary file beside it, and resolves its size. */
    finish(path: string): Promise<{ width: number; height: number; bytes: number }>;
}

function chunk(type: string, data: Buffer): Buffer {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "ascii");
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(data, crc32(head.subarray(4))) >>> 0, 0);
    return Buffer.concat([head, data, tail]);
}

/** `level` is the zlib level, 0 to 9 (default 6). */
export function createPngBandWriter(width: number, options: { level?: number } = {}): PngBandWriter {
    if (!Number.isInteger(width) || width < 1) {
        throw new Error(`a PNG needs a width of at least 1 px, got ${width}`);
    }

    const rowBytes = width * 4;
    const deflate = createDeflate({ level: options.level ?? 6 });
    const compressed: Buffer[] = [];
    deflate.on("data", (data: Buffer) => {
        compressed.push(data);
    });
    const ended = once(deflate, "end");
    let previous = new Uint8Array(rowBytes);
    let current = new Uint8Array(rowBytes);
    let height = 0;

    return {
        async append(band) {
            const sourceBytes = band.width * 4;
            const copied = Math.min(rowBytes, sourceBytes);
            const filtered = Buffer.alloc(band.height * (rowBytes + 1));
            for (let row = 0; row < band.height; row++) {
                current.set(band.data.subarray(row * sourceBytes, row * sourceBytes + copied));
                if (copied < rowBytes) {
                    current.fill(255, copied);
                }

                const at = row * (rowBytes + 1);
                filtered[at] = FILTER_UP;
                for (let i = 0; i < rowBytes; i++) {
                    filtered[at + 1 + i] = current[i] - previous[i];
                }

                [previous, current] = [current, previous];
            }

            height += band.height;
            if (!deflate.write(filtered)) {
                await once(deflate, "drain");
            }
        },

        async finish(path) {
            if (height === 0) {
                throw new Error(`${path}: no rows to write`);
            }

            deflate.end();
            await ended;
            const header = Buffer.alloc(13);
            header.writeUInt32BE(width, 0);
            header.writeUInt32BE(height, 4);
            header[8] = 8;
            header[9] = COLOR_RGBA;
            const data = Buffer.concat(compressed);
            const parts = [SIGNATURE, chunk("IHDR", header)];
            for (let at = 0; at < data.length; at += IDAT_BYTES) {
                parts.push(chunk("IDAT", data.subarray(at, at + IDAT_BYTES)));
            }

            parts.push(chunk("IEND", Buffer.alloc(0)));
            const png = Buffer.concat(parts);
            const partial = `${path}.${process.pid}.part`;
            try {
                await writeFile(partial, png);
                await rename(partial, path);
            } catch (error) {
                // The temporary file is ours; the caller gets the write or rename error, not a cleanup one.
                await rm(partial, { force: true }).catch((cleanupError: unknown) => {
                    log.warn({ partial, error: cleanupError }, "could not remove the temporary PNG");
                });
                throw error;
            }

            return { width, height, bytes: png.length };
        },
    };
}
