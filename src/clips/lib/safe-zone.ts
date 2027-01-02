import type { Box } from "./facts";

/**
 * The part of a 9:16 picture that no app lays its buttons or text over, 0..1 of the canvas. The strictest of the
 * numbers that the platforms publish themselves, each side on its own:
 * - YouTube, vertical video ads: 288 px top, 672 px bottom, 48 px left, 192 px right of 1080x1920
 *   https://support.google.com/google-ads/answer/9128498
 * - Meta, Instagram Reels: 14% top, 35% bottom, 6% each side
 *   https://www.facebook.com/business/ads-guide/update/video/instagram-reels
 * - TikTok publishes no single number: its zone depends on the length of the caption
 *   https://ads.tiktok.com/resources/help/article/tiktok-auction-in-feed-ads
 * - X publishes no zone for an organic video (searched 2026-12-28), so this box is used for it too
 */
export const SAFE_ZONE: Box = { x: 0.06, y: 0.15, width: 1 - 0.06 - 192 / 1080, height: 0.65 - 0.15 };

/**
 * Where a text goes when the free part is full: a large head in the middle of the picture leaves nothing above the
 * bottom 35%. No platform publishes this one; it is our own choice. The buttons on the right stay free, and so does
 * the lowest fifth, where the name and the caption of a post stand.
 */
export const LOW_ZONE: Box = { ...SAFE_ZONE, y: 0.1, height: 0.8 - 0.1 };

/**
 * The last resort, so that no spoken words are lost when a head fills everything above: the edges of the picture,
 * still clear of the buttons on the right. Only here a text can stand under the name and caption of a post.
 */
export const LAST_ZONE: Box = { ...SAFE_ZONE, y: 0.05, height: 0.9 - 0.05 };

/** Without safe zones only the edges stay free, where the apps lay their own bars. */
export const OPEN_ZONE: Box = { x: 0.01, y: 0.02, width: 0.98, height: 0.88 };

/** The middle of the free part. It lies left of the middle of the picture, because the buttons stand on the right. */
export const SAFE_CENTRE_X = Math.round((SAFE_ZONE.x + SAFE_ZONE.width / 2) * 1000) / 1000;

/** The widest a text may wrap, as a share of the canvas, so that it still fits between the edge and the buttons. */
export const SAFE_WRAP = 0.62;
