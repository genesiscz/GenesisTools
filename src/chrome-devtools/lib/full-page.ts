/**
 * A full-page image of any height: the page is captured in segments that stay below the height where one capture
 * repeats its picture (16,384 device px), and the segments are joined into ONE image.
 */
import { writeFile } from "node:fs/promises";
import { captureClip } from "@genesiscz/utils/chrome-devtools/capture";
import type { CdpLike } from "@genesiscz/utils/chrome-devtools/cdp-like";
import { callInPage } from "@genesiscz/utils/chrome-devtools/evaluate";
import { createPngBandWriter, type PngBandWriter } from "@genesiscz/utils/image/png-stream";
import { decodeImageRgba } from "@genesiscz/utils/image/raster";
import { encodeImage, imageFormatOf, stackImages } from "@genesiscz/utils/image/stack";
import { logger } from "@genesiscz/utils/logger";

const { log } = logger.scoped("chrome-devtools:full-page");

/** Half of the 16,384 device px where one capture starts again at the top of the page. */
const MAX_SEGMENT_DEVICE_PX = 8192;

/** The WebP format holds at most 16,383 px a side. */
export const WEBP_MAX_PX = 16_383;

export interface PageMetrics {
    /** CSS px. */
    width: number;
    height: number;
    /** devicePixelRatio. */
    scale: number;
}

/** CSS px. Top to bottom, no gap, no overlap. */
export interface Segment {
    y: number;
    height: number;
}

/** maxDevicePx is the height limit of one segment in device px. Default 8192. */
export function planSegments(metrics: PageMetrics, maxDevicePx = MAX_SEGMENT_DEVICE_PX): Segment[] {
    const height = Math.max(1, Math.ceil(metrics.height));
    const step = Math.max(1, Math.floor(maxDevicePx / metrics.scale));
    const segments: Segment[] = [];
    for (let y = 0; y < height; y += step) {
        segments.push({ y, height: Math.min(step, height - y) });
    }

    return segments;
}

export interface FullPageImage {
    path: string;
    /** Image px. */
    width: number;
    height: number;
    segments: number;
    /** Set when maxHeight cut the page. */
    cutAt?: number;
}

interface LayoutMetrics {
    cssContentSize?: { width: number; height: number };
    cssLayoutViewport?: { clientWidth: number; clientHeight: number };
}

/** The document's size as Chrome lays it out (what its own full-page capture uses), and the devicePixelRatio. */
export async function readPageMetrics(cdp: CdpLike): Promise<PageMetrics> {
    const layout = (await cdp.send("Page.getLayoutMetrics")) as LayoutMetrics;
    const scale = await callInPage(cdp, () => window.devicePixelRatio, undefined);
    const width = Math.max(layout.cssContentSize?.width ?? 0, layout.cssLayoutViewport?.clientWidth ?? 0);
    const height = Math.max(layout.cssContentSize?.height ?? 0, layout.cssLayoutViewport?.clientHeight ?? 0);
    return { width: Math.ceil(width), height: Math.ceil(height), scale: scale > 0 ? scale : 1 };
}

/**
 * Writes the whole page to `path` as ONE image: PNG, or WebP when the path ends in .webp and the image is at most
 * 16,383 px a side (a larger one is refused before anything is captured). `maxHeight` (CSS px) cuts a longer page.
 */
export async function captureFullPage(
    cdp: CdpLike,
    path: string,
    options: { maxHeight?: number } = {}
): Promise<FullPageImage> {
    const format = imageFormatOf(path);
    if (format === null) {
        throw new Error(`${path}: the image must end in .png or .webp; nothing was written`);
    }

    const metrics = await readPageMetrics(cdp);
    const cut = options.maxHeight !== undefined && metrics.height > options.maxHeight;
    const height = cut && options.maxHeight !== undefined ? options.maxHeight : metrics.height;
    const segments = planSegments({ ...metrics, height });
    const imageWidth = Math.round(metrics.width * metrics.scale);
    const imageHeight = Math.round(height * metrics.scale);
    if (format === "webp" && (imageWidth > WEBP_MAX_PX || imageHeight > WEBP_MAX_PX)) {
        const remedy = imageWidth > WEBP_MAX_PX ? "write a .png" : "write a .png, or cut the page";
        throw new Error(
            `the image would be ${imageWidth} x ${imageHeight} px and a WebP image holds at most ${WEBP_MAX_PX} px a side: ${remedy}; nothing was written`
        );
    }

    log.debug({ path, metrics, height, segments: segments.length, format }, "capturing a full page");
    const clipOf = (segment: Segment) => ({ x: 0, y: segment.y, w: metrics.width, h: segment.height });
    let size: { width: number; height: number };
    if (format === "webp") {
        const parts: Buffer[] = [];
        for (const segment of segments) {
            parts.push(await captureClip(cdp, clipOf(segment), true));
        }

        await writeFile(path, await encodeImage(await stackImages(parts), "webp"));
        size = { width: imageWidth, height: imageHeight };
    } else {
        let writer: PngBandWriter | undefined;
        for (const segment of segments) {
            const band = await decodeImageRgba(await captureClip(cdp, clipOf(segment), true));
            writer ??= createPngBandWriter(band.width);
            await writer.append(band);
        }

        if (!writer) {
            throw new Error(`${path}: the page has no segment to capture`);
        }

        size = await writer.finish(path);
    }

    log.debug({ path, ...size, segments: segments.length, cutAt: cut ? height : undefined }, "full-page image written");
    return { path, ...size, segments: segments.length, ...(cut ? { cutAt: height } : {}) };
}
