import { z } from "zod";
import { keyEaseSchema, keysAround } from "./keys";

/**
 * One point of the source picture (0..1 from its top left) that is in view at `atUs` of the source movie. Without an
 * `ease` the view starts and lands softly: a camera that stops hard makes a viewer sick.
 */
export const focusKeySchema = z.object({
    atUs: z.number().int().nonnegative(),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    ease: keyEaseSchema.optional(),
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
    const around = keysAround(track, us, "smooth");

    if (!around) {
        return undefined;
    }

    const { from, to, share } = around;
    return { x: from.x + (to.x - from.x) * share, y: from.y + (to.y - from.y) * share };
}
