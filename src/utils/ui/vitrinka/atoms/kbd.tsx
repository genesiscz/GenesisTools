// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/atoms/kbd.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// ONE key face (PM page grammar § 13, polish loop 5 K5-17, P225): the kit
// Kbd cap — mono at the key role in a --kbd-h box with --r-check corners and
// a 1px ring — in running text, a menu's shortcut column and inside a verb
// button alike. In a shortcut list it sits on L3 in the predicate ink; inside
// a button (ButtonKey: Intake's "Accept [A]", a decision card's "Approve
// [A]", a QA verdict's [P]) it takes the button's own ink (currentColor)
// and rings at the button's contrast, transparent inside — the same cap, so
// six key marks on one bar read as one face (two faces, 04/036). `.kbd-hint`
// steps it back where touch has no keys.
//
// Polish loop 8 (K8-9, § L8 § 13; P332): A KEY INSIDE A BUTTON IS GLYPHS,
// NOT A CAP — ringed boxes inside filled buttons read louder than the
// primary. ButtonKey prints the key as text alone: --t-id in the button's
// own ink at 60% (color-mix of currentColor), no ring, no box, --sp-1 after
// the label (Button `shortcut` and CardBarVerb `keyHint` alike; the
// reference modal's "Create ⌘↵"). The boxed cap stays for keys on the
// ground (Kbd).
import type { ReactNode } from "react";

/** The cap's box (a key on the ground). */
const KBD_CAP = "inline-flex h-[var(--kbd-h)] min-w-[var(--kbd-h)] shrink-0 items-center justify-center rounded-[var(--r-check)] border border-solid px-1 [font:var(--t-id)]";

/** The key inside a verb button: its glyphs in the button's own ink at 60%,
 *  --sp-1 after the label (app.css `.kit-kbd.is-in-button`). `flush`: the
 *  button's own gap stands before it (the kit Button's `shortcut`), pulled
 *  back to --sp-1. */
export function ButtonKey({ children, flush = false }: { children: ReactNode; flush?: boolean }) {
  return <kbd className={`kbd-hint kit-kbd is-in-button inline-flex shrink-0 items-center [font:var(--t-id)]${flush ? " is-flush" : ""}`} aria-hidden="true">{children}</kbd>;
}

/** A key cap in running text or a shortcut list: "Save ⌘ S". Mono at the
 *  key role, on surface-2, so it reads as a key, never as a button. Polish
 *  loop 6 (K6-14): the command palette's shortcut and the search field's
 *  `/` paint this cap too — ONE key face, everywhere. */
export function Kbd({ children, className, "aria-hidden": hidden }: { children: ReactNode; className?: string; "aria-hidden"?: boolean }) {
  return <kbd className={`${KBD_FACE}${className ? ` ${className}` : ""}`} aria-hidden={hidden || undefined}>{children}</kbd>;
}

/** The Kbd cap's classes, for a primitive that renders its own <kbd> (the
 *  command palette's CommandKbd). */
export const KBD_FACE = `kit-kbd ${KBD_CAP} border-hairline-2 bg-surface-2 text-vk-muted-foreground`;
