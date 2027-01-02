import { z } from "zod";
import { hashtagsOf, mentionsOf } from "./caption-parts";
import type { Platform } from "./types";

/** How much of a site's limit a text uses, so a window can draw a counter beside it. */
export const textCounterSchema = z.object({
    field: z.string(),
    used: z.number(),
    max: z.number(),
    unit: z.enum(["characters", "bytes", "hashtags", "tags"]),
});
export type TextCounter = z.infer<typeof textCounterSchema>;

/**
 * X counts "weighted" characters: https://github.com/twitter/twitter-text/blob/master/config/v3.json and
 * https://docs.x.com/fundamentals/counting-characters, read 2026-12-28. Every link counts as 23.
 */
const X_LINK_WEIGHT = 23;
const X_LIGHT_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0, 4351],
    [8192, 8205],
    [8208, 8223],
    [8242, 8247],
];
const LINK =
    /(?<![\w@./-])(?:https?:\/\/[^\s]+|(?:[a-z0-9-]+\.)+(?:com|net|org|tv|gg|cz|sk|io|me|co|live|app|be|ly)(?![a-z0-9-])(?:\/[^\s]*)?)/giu;

export function linksIn(text: string): string[] {
    return (text.match(LINK) ?? []).map((link) => link.replace(/[.,!?;:)]+$/, ""));
}

const isEmoji = (grapheme: string) =>
    /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(grapheme) || grapheme.includes("\u20e3");

export function xLength(text: string): number {
    let rest = text.normalize("NFC");
    let total = 0;

    for (const link of linksIn(rest)) {
        rest = rest.replace(link, "");
        total += X_LINK_WEIGHT;
    }

    for (const { segment } of new Intl.Segmenter().segment(rest)) {
        // An emoji counts as two, however many code points it is made of.
        if (isEmoji(segment)) {
            total += 2;
            continue;
        }

        for (const char of segment) {
            const point = char.codePointAt(0) ?? 0;
            total += X_LIGHT_RANGES.some(([from, to]) => point >= from && point <= to) ? 1 : 2;
        }
    }

    return total;
}

export const YOUTUBE_LIMITS = { titleChars: 100, descriptionBytes: 5000, tagsChars: 500 } as const;

/** YouTube's own counting of the tags: a comma between two, and two quotes around a tag with a space. */
export function youtubeTagsLength(tags: readonly string[]): number {
    const sizes = tags.map((tag) => [...tag].length + (tag.includes(" ") ? 2 : 0));
    return sizes.reduce((sum, size) => sum + size, 0) + Math.max(0, tags.length - 1);
}

export const X_LIMITS = { chars: 280, premiumChars: 25_000 } as const;

export function textCounters(input: {
    platform: Platform;
    title: string;
    caption: string;
    tags: readonly string[];
    /** An X account with Premium may write much more. */
    premium?: boolean;
}): TextCounter[] {
    const { platform, title, caption, tags, premium } = input;
    const counter = (field: string, used: number, max: number, unit: TextCounter["unit"]) => ({
        field,
        used,
        max,
        unit,
    });

    switch (platform) {
        case "youtube":
            return [
                counter("title", [...title].length, YOUTUBE_LIMITS.titleChars, "characters"),
                counter("description", Buffer.byteLength(caption), YOUTUBE_LIMITS.descriptionBytes, "bytes"),
                counter("tags", youtubeTagsLength(tags), YOUTUBE_LIMITS.tagsChars, "characters"),
            ];
        case "x":
            return [counter("text", xLength(caption), premium ? X_LIMITS.premiumChars : X_LIMITS.chars, "characters")];
        case "tiktok":
            return [counter("caption", caption.length, 2200, "characters")];
        case "instagram":
            return [
                counter("caption", caption.length, 2200, "characters"),
                counter("hashtags", hashtagsOf(caption).length, 30, "hashtags"),
                counter("tagged names", mentionsOf(caption).length, 20, "tags"),
            ];
        case "facebook":
            return [];
    }
}
