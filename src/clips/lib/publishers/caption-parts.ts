import type { ClipFile, PostFinding } from "./types";

export const hashtagsOf = (caption: string): string[] => caption.match(/#[\p{L}\p{N}_]+/gu) ?? [];
/** A name inside an address (tiktok.com/@name) tags nobody. */
export const mentionsOf = (caption: string): string[] => caption.match(/(?<![\w/.])@[\w.]*\w/g) ?? [];

/** What a site takes. Every number comes from its document, see each driver. */
export interface FileLimits {
    minSec: number;
    maxSec: number;
    maxBytes: number;
    minFps: number;
    maxFps: number;
    minSide: number;
    maxWidth: number;
    maxHeight: number;
    /** Names as ffprobe gives them. */
    codecs: readonly string[];
}

export function checkFile(site: string, clip: ClipFile, limits: FileLimits): PostFinding[] {
    const found: PostFinding[] = [];
    const refuse = (message: string) => found.push({ rule: "file", status: "missing", message });
    const { durationSec, frameRate, width, height, codec, bytes } = clip;

    if (durationSec === null || width === null || height === null) {
        refuse("the file holds no video that can be read");
        return found;
    }

    if (durationSec < limits.minSec || durationSec > limits.maxSec) {
        refuse(`${site} takes ${limits.minSec} to ${limits.maxSec} seconds, the clip has ${durationSec.toFixed(1)}`);
    }

    if (bytes > limits.maxBytes) {
        refuse(`${site} takes ${Math.round(limits.maxBytes / 1e6)} MB, the clip has ${Math.ceil(bytes / 1e6)} MB`);
    }

    // 59.94 and 29.97 are counted as what they stand for.
    if (frameRate !== null && (Math.round(frameRate) < limits.minFps || Math.round(frameRate) > limits.maxFps)) {
        refuse(
            `${site} takes ${limits.minFps} to ${limits.maxFps} frames a second, the clip has ${frameRate.toFixed(1)}`
        );
    }

    if (Math.min(width, height) < limits.minSide || width > limits.maxWidth || height > limits.maxHeight) {
        refuse(`${site} does not take a picture of ${width}x${height}`);
    }

    if (codec !== null && !limits.codecs.includes(codec)) {
        refuse(`${site} does not take the codec ${codec}`);
    }

    return found.length > 0 ? found : [{ rule: "file", status: "ok", message: `${site} takes this file` }];
}

/** Counted in UTF-16 units, as TikTok counts them; an emoji is two. */
export function checkCaptionLength(site: string, caption: string, max: number): PostFinding[] {
    return caption.length > max
        ? [
              {
                  rule: "caption",
                  status: "missing",
                  message: `${site} takes ${max} characters, the caption has ${caption.length}`,
              },
          ]
        : [];
}
