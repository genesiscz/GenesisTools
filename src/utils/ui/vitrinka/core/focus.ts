// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/focus.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The ONE focus face of a bare kit control (polish loop 2, P45/P79): a quiet
// verb, a FactButton, a SeeAll, a fold or a name button carries no box of
// its own, so the keyboard's mark is the accent outline 2px off its words
// (the board's focus underline is the field's; this is the control's). A
// boxed control (kit Button, Chip) brings its own ring.
// A ring that clears the UA outline with `outline-none` names its style on
// focus too: Tailwind 4's `outline-none` sets `--tw-outline-style: none`, and
// `focus-visible:outline-2` draws `outline-style: var(--tw-outline-style)`,
// so the focused width alone paints nothing; `focus-visible:outline-solid`
// sets the variable back (vitr:task/vt-2765). Every hand-written copy of
// this class carries the same token.
export const FOCUS_RING = "outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-vk-accent";
