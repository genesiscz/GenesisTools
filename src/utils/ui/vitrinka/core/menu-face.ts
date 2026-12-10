// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/menu-face.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The kit menu face as class strings (DESIGN.md § Component map, the
// menu row; shell polish § 5.4): ONE panel and ONE row, painted by
// DropdownMenu's React rows and by `ui/dom/menu`'s DOM painters (the shell's
// context menu, the ★ menu) alike, so a right-click menu and every React
// dropdown are one face. Kept here, apart from the radix module, so the DOM
// twin carries no React.

/** A menu panel that floats without radix: L2, a --hairline-2 ring,
 *  --r-panel, the one soft shadow (--shadow-card), 4px in, at most
 *  --w-picker wide. Place it with placeFloating / useFloating; never in flow. */
export const MENU_PANEL =
  "kit-menu-panel z-[var(--z-menu)] flex max-w-[var(--w-picker)] min-w-0 flex-col overflow-hidden rounded-[var(--r-panel)] bg-surface p-1 leading-5 text-vk-foreground shadow-[inset_0_0_0_1px_var(--hairline-2),var(--shadow-card)] outline-none";

/** A menu row's frame: 32px (its 20px line on 4px insets), --r-ctl, `meta`,
 *  the 20px lead slot then the label on the menu's one x (12px gap); the
 *  hover wash is also the keyboard highlight (`.pm-picker-row`). It carries
 *  no ink: a row is the frame plus ONE ink, MENU_INK or MENU_DANGER, so a
 *  plain class join (ui/dom) never leans on the CSS order (G26-3). */
export const MENU_ROW_FRAME =
  "pm-picker-row relative flex min-h-8 cursor-default select-none items-center gap-3 rounded-ctl px-3 py-1 pointer-coarse:min-h-11 [font:var(--t-meta)] outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50";

/** A row's ink: the body ink. */
export const MENU_INK = "text-vk-foreground";

/** A destructive row's ink, the bug red (the kit danger button's and
 *  TextAction danger's), kept when the row is highlighted. */
export const MENU_DANGER = "text-[var(--color-type-bug)] data-[highlighted]:text-[var(--color-type-bug)]";

/** A row's face: the frame and its one ink. */
export function menuRow(danger?: boolean): string {
  return `${MENU_ROW_FRAME} ${danger ? MENU_DANGER : MENU_INK}`;
}

/** A plain row (the frame in the body ink), for a hand-built row. */
export const MENU_ROW = menuRow();

/** A menu row that is a <button> (a DOM menu's item, a popover menu's row):
 *  the row face with the UA button face taken off, its fill, border and
 *  centred words, so it paints as the kit row on every device; the hover
 *  wash and the keyboard cursor stay `.pm-picker-row`'s (vt-2541). Still
 *  the frame and ONE ink (G26-3): a danger button row is
 *  `menuButtonRow(true)`, never MENU_BUTTON_ROW joined with MENU_DANGER. */
export function menuButtonRow(danger?: boolean): string {
  return `${menuRow(danger)} w-full border-0 bg-transparent text-left`;
}

/** A plain <button> row, in the body ink. */
export const MENU_BUTTON_ROW = /* @__PURE__ */ menuButtonRow();

/** A group's label over its rows: the kicker, faint. */
export const MENU_LABEL = "px-3 pb-1 pt-2 [font:var(--t-kicker)] tracking-[var(--t-kicker-track)] text-faint";

/** The hairline between groups. */
export const MENU_SEPARATOR = "my-1 h-px bg-hairline";
