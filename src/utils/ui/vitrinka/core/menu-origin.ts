// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/menu-origin.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The transform-origin of a hand-placed menu (PM loop D351, RM7): the edge
// that faces its anchor (a menu above the caret grows from its foot), at its
// aligned end. The React twin is kit/atoms/dropdown-menu `useMenuPresence`,
// the DOM twin ui/dom/menu `menuPresence` (P22-M9); both read it here, so a
// DOM-built menu never pulls the radix menu in.
export function menuOrigin(side: "top" | "bottom" | "left" | "right", align: "start" | "center" | "end" = "start"): string {
  const along = align === "start" ? "left" : align === "end" ? "right" : "center";
  if (side === "top") return `${along} bottom`;
  if (side === "bottom") return `${along} top`;
  const cross = align === "start" ? "top" : align === "end" ? "bottom" : "center";
  return `${side === "left" ? "right" : "left"} ${cross}`;
}
