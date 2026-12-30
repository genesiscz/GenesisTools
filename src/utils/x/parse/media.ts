import type { XMedia, XVariant } from "../types";

/** X writes the size of an mp4 rendition into its path: `/vid/avc1/1280x720/`. */
export function variantSize(url: string): { width: number; height: number } | null {
    const match = /\/(\d{2,5})x(\d{2,5})\//.exec(url);
    return match ? { width: Number(match[1]), height: Number(match[2]) } : null;
}

export function containerOf(url: string, contentType?: string | null): XVariant["container"] | null {
    if (contentType === "video/mp4" || /\.mp4(?:\?|$)/.test(url)) {
        return "mp4";
    }

    return /mpegurl/i.test(contentType ?? "") || /\.m3u8(?:\?|$)/.test(url) ? "m3u8" : null;
}

/**
 * The mp4 rendition to take: the best one, the best one not taller than `maxHeight`, or the smallest. A video whose
 * renditions are all taller than `maxHeight` gives its smallest one.
 */
export function pickMp4(
    media: Pick<XMedia, "variants">,
    want: { maxHeight?: number; smallest?: boolean } = {}
): XVariant | null {
    const files = media.variants
        .filter((variant) => variant.container === "mp4")
        .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
    const smallest = files.at(-1) ?? null;

    if (want.smallest) {
        return smallest;
    }

    const { maxHeight } = want;

    if (maxHeight === undefined) {
        return files[0] ?? null;
    }

    return files.find((file) => (variantSize(file.url)?.height ?? 0) <= maxHeight) ?? smallest;
}

/** The address a media item is known by: the photo itself, the best mp4, else the playlist. */
export function mainUrl(variants: XVariant[]): string | null {
    return pickMp4({ variants })?.url ?? variants[0]?.url ?? null;
}
