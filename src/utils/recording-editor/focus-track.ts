import { z } from "zod";

/** How the view reaches a point: "smooth" (absent) starts and lands softly, "linear" moves evenly, "cut" jumps at `atUs`. */
export const FOCUS_EASES = ["smooth", "linear", "cut"] as const;

/** One point of the source picture (0..1 from its top left) that is in view at `atUs` of the source movie. */
export const focusKeySchema = z.object({
    atUs: z.number().int().nonnegative(),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    ease: z.enum(FOCUS_EASES).optional(),
});
export type FocusKey = z.infer<typeof focusKeySchema>;

export const FOCUS_TRACK_MAX = 2000;

/** In time order; of two points at one time the later one in the list wins. */
export function sortedFocusTrack(track: readonly FocusKey[]): FocusKey[] {
    const byTime = new Map(track.map((key) => [key.atUs, key]));
    return [...byTime.values()].sort((a, b) => a.atUs - b.atUs);
}

/**
 * The point in view at a source time; the ends hold before the first point and after the last. The Swift renderer
 * reads the same track (FocusTrack.swift); focus-track.cases.json pins both.
 */
export function focusAt(track: readonly FocusKey[], us: number): { x: number; y: number } | undefined {
    const nextIndex = track.findIndex((key) => key.atUs > us);
    const from = nextIndex < 0 ? track.at(-1) : track[Math.max(0, nextIndex - 1)];

    if (!from) {
        return undefined;
    }

    const to = nextIndex > 0 ? track[nextIndex] : from;

    if (to === from || to.ease === "cut") {
        return { x: from.x, y: from.y };
    }

    const t = (us - from.atUs) / (to.atUs - from.atUs);
    const amount = to.ease === "linear" ? t : t * t * (3 - 2 * t);
    return { x: from.x + (to.x - from.x) * amount, y: from.y + (to.y - from.y) * amount };
}
