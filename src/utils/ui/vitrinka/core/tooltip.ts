// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/tooltip.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The tooltip's ONE timing and geometry contract (nav shell redesign I4),
// shared by the document-owned chrome layer (ui/dom/tooltip.ts, every
// `.tipd[aria-label]` / `[data-tip]` outside the board world) and the radix
// pill (kit/atoms/tooltip.tsx) — so the two faces cannot drift again (they
// had: 8px vs 6px offset, a literal font stack vs `--sans`). The surface
// tokens are `.vt-tip` in style.css, which the radix pill wears itself.
//
// The appear delay is the person's `tooltipDelay` pref, mirrored by the
// shell onto html[data-tips]: no attribute = calm (200ms on hover),
// `instant` = 0, `off` = no hover tips at all. Keyboard focus is ALWAYS
// instant, in every mode — "off" never silences a focused control's name.

import { tokenMs } from "./motion";

export type TipsMode = "calm" | "instant" | "off";

/** The pill's distance from its anchor, in px. */
export const TIP_GAP = 8;
/** The viewport inset a pill never crosses (flip + shift), in px. */
export const TIP_PAD = 8;
/** A second tip within this window of the last one shows at once, so a
 *  sweep along a toolbar reads as one gesture (radix's skipDelayDuration). */
export const TIP_SKIP_MS = 300;

const HOVER_DELAY_MS: Record<Exclude<TipsMode, "off">, number> = { get calm() { return tokenMs("--tt-calm-delay"); }, instant: 0 };

/** The person's tooltip mode, read live off html[data-tips]. */
export function tipsMode(root: Element | null = typeof document === "undefined" ? null : document.documentElement): TipsMode {
  const v = root?.getAttribute("data-tips");
  return v === "instant" || v === "off" ? v : "calm";
}

/** The hover delay for `mode`, or null when hover never shows a tip. */
export function hoverDelay(mode: TipsMode): number | null {
  return mode === "off" ? null : HOVER_DELAY_MS[mode];
}

/** Press mode (html[data-press]) is a capture: no tip ever paints. */
export function tipsSilenced(root: Element | null = typeof document === "undefined" ? null : document.documentElement): boolean {
  return root?.hasAttribute("data-press") ?? false;
}
