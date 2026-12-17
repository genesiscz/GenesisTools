// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/edge-room.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The room a radix floating layer (popover, dropdown menu) keeps from the
// screen: `side` px clear of every edge, the top also clears whatever sticky
// chrome covers it — the phone shell's head (`.m-head`, the status-bar inset
// inside it), or the `--sa-t` inset alone where no head shows: a layer
// flipped up or docked never cuts across the head's title and buttons, nor
// rides under the clock — and the bottom also clears whatever fixed chrome
// covers it — the phone shell's tab bar, or the home-indicator inset where
// no bar shows.
// Measured when the layer opens (content mounts on
// open), so a hidden bar costs nothing, and read again when the keyboard
// rises or falls (`useKeyboardUp`): a picker whose field summons the
// keyboard measured the bar a moment before the keyboard hid it, and kept
// the bar's room out of the little the keyboard left. Radix reads the
// result as `collisionPadding` and publishes the room left as
// `--radix-*-content-available-height`, which the layers cap themselves at.
export interface EdgeRoom { top: number; right: number; bottom: number; left: number }

/** The px a fixed bottom bar covers right now (0 when absent or parked). */
function coveredBottom(): number {
  if (typeof document === "undefined") return 0;
  // The keyboard is up (html[data-kb], mobile-shell.ts): the screen ends at
  // the keyboard and the bar is gone behind it, so nothing stands on the foot.
  if (document.documentElement.hasAttribute("data-kb")) return 0;
  const bar = document.querySelector<HTMLElement>("[data-m-tabbar]");
  const rect = bar?.getBoundingClientRect();
  // A foot bar only: on a landscape phone the tabs are a rail at the start
  // edge (mobile.css), as tall as the screen, and cover no foot.
  if (rect && rect.height > 0 && rect.width > rect.height && rect.top < window.innerHeight) return Math.ceil(window.innerHeight - rect.top);
  return inset("--sa-b");
}

/** The px the phone shell's sticky head covers right now — down to its
 *  bottom hairline, the status-bar inset included — or the inset alone when
 *  no head shows (a desktop, an embed, a route that hides it). */
function coveredTop(): number {
  if (typeof document === "undefined") return 0;
  const sa = inset("--sa-t");
  const rect = document.querySelector<HTMLElement>("html[data-mshell] .m-head")?.getBoundingClientRect();
  return rect && rect.height > 0 && rect.bottom > 0 ? Math.max(sa, Math.ceil(rect.bottom)) : sa;
}

/** A safe-area inset token (style.css `--sa-*`, env() resolved) in px; 0
 *  where none applies (a desktop, an embed's zeroed shell). */
function inset(token: "--sa-t" | "--sa-b"): number {
  if (typeof document === "undefined") return 0;
  const px = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(token));
  return Number.isFinite(px) ? px : 0;
}

/** `side` px clear of every edge (24 on a phone-width screen, where the
 *  glass edge and its rounded corners eat the margin and a dialog stands
 *  16px off the screen — a picker 8px inside its border, never lying on
 *  it, rounded corner notched onto the straight edge; 12 elsewhere); a
 *  number from a caller replaces the sides, the top always adds the
 *  covered head band (or the status-bar inset) and the bottom the covered
 *  foot band. */
export function edgeRoom(side = typeof window !== "undefined" && window.innerWidth <= 760 ? 24 : 12): EdgeRoom {
  return { top: side + coveredTop(), right: side, left: side, bottom: side + coveredBottom() };
}
