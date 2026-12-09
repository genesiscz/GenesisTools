// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/atoms/item-lead.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The leading slot of every menu and command row (nav shell redesign
// I9–I11): a fixed 20px box before the words, where a state dot, a type
// glyph, a priority glyph or a person (ActorAvatar sm / EmptyAvatar) sits.
// Fixed, so every row's words start on ONE edge whether or not its lead
// draws anything — "Unassigned" lines up with the people above it. Always
// aria-hidden: the row's words are its name, and an avatar's own label
// inside would double it ("alice alice").
//
// CommandItem and DropdownMenu{,Checkbox,Radio}Item take it as `lead`; a
// hand-built row (FacetRow) renders it directly. Its own sheet rule is
// `.vt-item-lead` (app.css, kit block).
import type { ReactNode } from "react";

export function ItemLead({ children }: { children?: ReactNode }) {
  return <span className="vt-item-lead" aria-hidden="true">{children}</span>;
}
