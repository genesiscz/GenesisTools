import { z } from "zod";
import { AUDIENCES } from "./audience/levels";
import { type ByMode, CHAT, inMode, MODES, ZOOM } from "./modes";
import type { ParamValues } from "./params";

/** The big switches of a clip. One of them changes many proposals at once. */
export const LAYOUT_LOOKS = ["steady", "moving", "face", "whole"] as const;
export const AMOUNTS = ["none", "few", "many"] as const;
export type Amount = (typeof AMOUNTS)[number];

export const clipLookSchema = z.object({
    /** steady: the face above, the game below, and nothing moves. moving: the larger one of the two changes. */
    layout: z.enum(LAYOUT_LOOKS),
    zooms: z.enum(AMOUNTS),
    chat: z.enum(AMOUNTS),
    captions: z.boolean(),
    /** How freely the director works. careful: few effects at sure moments. wild: more, and at weaker moments too. */
    mode: z.enum(MODES),
    /** Who may watch it: which words are hidden, from "raw" to "with-children" (audience/levels.ts). */
    audience: z.enum(AUDIENCES),
});
export type ClipLook = z.infer<typeof clipLookSchema>;

/**
 * The owner's taste, as he said it when he saw the first clips: a calm layout, few and soft zooms, no moving seam. It
 * is the start of every clip. "Use always" writes over it, in `taste.json` of the clips folder (taste.ts).
 */
export const OWNERS_LOOK: ClipLook = {
    layout: "steady",
    zooms: "few",
    chat: "few",
    captions: true,
    mode: "normal",
    audience: "grown-ups",
};

/** Where the owner's taste is not what the effect says by itself. */
export const OWNERS_VALUES: Readonly<Record<string, ParamValues>> = {};

/** Which effects a switch governs, and how many of them it lets into the clip. */
export const ZOOM_EFFECTS: ReadonlySet<string> = new Set(["punch-in", "slow-push", "depth-move"]);
export const CHAT_EFFECTS: ReadonlySet<string> = new Set([
    "chat-punchline",
    "chat-storm",
    "emote-rain",
    "vote-bar",
    "mood-line",
    "called-it",
]);
export const CAPTION_EFFECTS: ReadonlySet<string> = new Set(["acting-captions", "speech-bubble"]);

/** What a switch lets in: "few" is what the mode says, "many" what the wild mode says. */
export function amountOf(look: ClipLook, part: "zooms" | "chat"): number {
    const { perClip } = part === "zooms" ? ZOOM : CHAT;
    return { none: 0, few: perClip[look.mode], many: perClip.wild }[look[part]];
}

/**
 * How many of one effect a clip of this look carries, and how far apart. "Many" on its switch is the wild mode for it.
 * A short clip carries half of it, but one at least.
 */
export function limitsOf(
    look: ClipLook,
    effect: string,
    { perClip, apartSec }: { perClip: ByMode; apartSec: ByMode },
    { isShort = false }: { isShort?: boolean } = {}
) {
    const amount = ZOOM_EFFECTS.has(effect) ? look.zooms : CHAT_EFFECTS.has(effect) ? look.chat : "few";
    const mode = amount === "many" ? "wild" : look.mode;
    const usual = amount === "none" ? 0 : inMode(perClip, mode);
    return { most: isShort && usual > 1 ? Math.floor(usual / 2) : usual, apart: inMode(apartSec, mode) };
}

/** Whether the look leaves room for an effect at all. */
export function allows(look: ClipLook, effect: string): boolean {
    return !(
        (look.zooms === "none" && ZOOM_EFFECTS.has(effect)) ||
        (look.chat === "none" && CHAT_EFFECTS.has(effect)) ||
        (!look.captions && CAPTION_EFFECTS.has(effect))
    );
}
