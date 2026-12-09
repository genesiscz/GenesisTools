// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/row-press.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The row's press (kit TaskRow, ItemRow; DataTable's rule): a press anywhere
// on a row that is not itself a control opens what the row names — the same
// way its title does. A plain click calls `onOpen` (the peek); a modified
// click on a row with an `href` leaves for the thing's own page; a text
// selection is never an open; with only an `href` the title link's own
// click runs, so pjax and the router see a link.
import type { MouseEvent, RefObject } from "react";

/** What a press on the row must leave alone: it is its own control. */
export const ROW_CONTROL = "a, button, input, select, textarea, label, summary, [role=button], [role=checkbox], [role=switch], [role=menuitem], [contenteditable=true]";

/** The primary button with no modifier: the press the row answers itself. */
export const isPlainClick = (e: MouseEvent<Element>): boolean => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey;

/** The row's onClick: open through `onOpen`, `href` or the title's own click. */
export function pressRow(e: MouseEvent<HTMLElement>, { href, onOpen, title }: { href?: string; onOpen?: () => void; title: RefObject<HTMLElement | null> }): void {
  if (e.defaultPrevented || e.button !== 0) return;
  if (e.target instanceof Element && e.target.closest(ROW_CONTROL)) return;
  if (window.getSelection()?.toString()) return;
  if (href && (e.metaKey || e.ctrlKey || e.shiftKey)) { window.open(href, "_blank", "noopener"); return; }
  if (onOpen) { onOpen(); return; }
  title.current?.click();
}

/** The title link's click: a plain click opens in place when the row has
 *  `onOpen`; a modified one follows the link. */
export function titleLinkClick(onOpen: (() => void) | undefined) {
  if (!onOpen) return undefined;
  return (e: MouseEvent<HTMLAnchorElement>) => {
    if (!isPlainClick(e)) return;
    e.preventDefault();
    e.currentTarget.focus();
    onOpen();
  };
}
