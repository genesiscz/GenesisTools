// Copied from vitrinka/internal/web/src/kit/atoms/dropdown-menu.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// shadcn DropdownMenu on radix: the `.` actions menu and per-row "more".
// Items are text rows at body ink with a hairline between groups; a row may
// carry a fixed leading slot (`lead`, ItemLead) — never a free icons grid.
// The menu keeps `edgeRoom()` clear of the screen (above a phone's tab bar)
// and its rows scroll inside when taller than the room radix reports, under
// a fade on the side with more. A pick made
// with the pointer or a tap leaves focus where the person put it instead of
// handing it back to the trigger — a returned focus rings the trigger and
// opens its tooltip, which nobody asked for; Esc and keyboard picks still
// return focus to the trigger.
import { DropdownMenu as Primitive } from "radix-ui";
import { Children, isValidElement, useEffect, useId, useRef, type ComponentProps, type ReactNode } from "react";
import { cn } from "../core/cn";
import { edgeRoom } from "../core/edge-room";
import { useKeyboardUp } from "../core/media";
import { usePresence } from "../core/presence";
import { ChosenMark } from "./chosen-mark";
import { Check, ChevronDown, ChevronUp } from "./icons";
import { ItemLead } from "./item-lead";
import { Kbd } from "./kbd";
import { useScrollEdges } from "../core/scroll-edges";
import { MENU_LABEL, MENU_PANEL as MENU_PANEL_FACE, MENU_ROW as MENU_ROW_FACE, MENU_SEPARATOR, menuRow } from "../core/menu-face";

export const DropdownMenu = Primitive.Root;
export const DropdownMenuTrigger = Primitive.Trigger;
export const DropdownMenuGroup = Primitive.Group;
export const DropdownMenuSub = Primitive.Sub;
export const DropdownMenuRadioGroup = Primitive.RadioGroup;

export function DropdownMenuContent({ className, sideOffset = 6, align = "end", collisionPadding, onPointerDown, onKeyDown, onCloseAutoFocus, children, ...props }: ComponentProps<typeof Primitive.Content>) {
  const byPointer = useRef(false);
  // The rows scroll inside the island, never the island itself: a menu
  // taller than its room (a phone's Display menu, eleven 44px rows) ends on
  // the picker lists' short fade where more rows wait (`.pm-picker-scroll`
  // data-more / data-more-up), never on a row sliced mid-glyph by a plain
  // rounded edge; the island's own border and padding stay whole. The fade
  // alone read as the island's padding whenever the cut fell between rows
  // (Collapse all wholly under it, nothing faded in sight), so the side with
  // more also carries a small chevron in the fade, outside the masked
  // scroller: the menu says it scrolls wherever the rows break.
  // The room is read at render: the keyboard rising or falling re-reads it.
  useKeyboardUp();
  const scroll = useScrollEdges();
  return (
    <Primitive.Portal>
      <Primitive.Content
        sideOffset={sideOffset}
        align={align}
        collisionPadding={typeof collisionPadding === "object" ? collisionPadding : edgeRoom(collisionPadding)}
        onPointerDown={(event) => { byPointer.current = true; onPointerDown?.(event); }}
        onKeyDown={(event) => { byPointer.current = false; onKeyDown?.(event); }}
        onCloseAutoFocus={(event) => {
          if (byPointer.current) event.preventDefault();
          byPointer.current = false;
          onCloseAutoFocus?.(event);
        }}
        data-tier="panel"
        className={cn(
          "vt-island vt-menu z-[var(--z-menu)] flex max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-[200px] flex-col overflow-hidden rounded-panel border border-hairline-2 p-1 leading-5 text-vk-foreground shadow-float outline-none",
          className,
        )}
        {...props}
      >
        <div ref={scroll.ref} {...scroll.edgeProps} className="pm-picker-scroll min-h-0 overflow-y-auto overscroll-contain"><OpenOnChecked />{children}</div>
        {scroll.edgeProps["data-more-up"] ? <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-1 flex h-4 items-center justify-center text-faint"><ChevronUp size={12} /></span> : null}
        {scroll.edgeProps["data-more"] ? <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-1 flex h-4 items-center justify-center text-faint"><ChevronDown size={12} /></span> : null}
      </Primitive.Content>
    </Primitive.Portal>
  );
}

/** A radio menu opens with the highlight on its checked row (polish loop
 *  5, K5-10, P228): once the menu has taken focus, the checked radio row
 *  takes it — the hover wash marks it, the ✓ says it is chosen. */
function OpenOnChecked() {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const menu = ref.current?.closest<HTMLElement>("[role=menu]");
    const id = requestAnimationFrame(() => menu?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')?.focus({ preventScroll: false }));
    return () => cancelAnimationFrame(id);
  }, []);
  return <span ref={ref} hidden />;
}

export function DropdownMenuSubContent({ className, children, ...props }: ComponentProps<typeof Primitive.SubContent>) {
  return (
    <Primitive.Portal>
      <Primitive.SubContent
        data-tier="panel"
        // (GenesisTools) A long submenu caps at the room Radix says is left and scrolls inside, as the menu does.
        className={cn("vt-island vt-menu z-[var(--z-menu)] flex max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-[180px] flex-col overflow-hidden rounded-panel border border-hairline-2 p-1 leading-5 text-vk-foreground shadow-float outline-none", className)}
        {...props}
      >
        <div className="pm-picker-scroll min-h-0 overflow-y-auto overscroll-contain">{children}</div>
      </Primitive.SubContent>
    </Primitive.Portal>
  );
}

// Same active-row treatment as the command list: rows rest at body ink and
// the active one takes the hover wash (.pm-picker-row; polish loop 5,
// K5-10 — never the accent bar). A row is a menu item (a div), which the coarse-pointer button
// sweep never reaches, so it takes its 44px touch floor here. A row is 32px:
// its 20px line on 4px insets, floored by min-h-8 (the 4px grid has no 6px).
// Polish loop 3 (K3-11, P67): a row with a `hint` is 48px — the label over
// one hint line in --t-meta faint ink — and every label stands on ONE x
// (the 20px lead slot, the 12px gap); a shortcut prints kit Kbds.
// The strings live in kit/core/menu-face, shared with the DOM painters
// (ui/dom/menu) so the shell's hand-built menus wear this face too.
const itemClass = MENU_ROW_FACE;

/** The menu face for a list that floats WITHOUT radix (polish loop 6,
 *  K6-19, P260): the composer's @-picker, a caret menu — L2, a --hairline-2
 *  ring, --r-panel, the one soft shadow (--shadow-card), 4px in, at most
 *  --w-picker wide. Place it with useFloating; never in flow. */
export const MENU_PANEL = MENU_PANEL_FACE;

/** A hand-mounted menu's presence on the 05 recipe (PM loop D351, RM7) —
 *  what radix Presence gives every DropdownMenu and Popover: `mounted`
 *  holds a closing panel for --dropdown-close-dur after `open` turns false,
 *  and `data-state` drives `.vt-menu` (open: from --dropdown-pre-scale on
 *  --dropdown-open-dur; closed: to --dropdown-closing-scale). Spread
 *  `data-state` on the panel beside the `vt-menu` class, give it
 *  `menuOrigin(side)` as its transform-origin, and render it while
 *  `mounted` (with what it last showed). Motion off closes at once. */
export function useMenuPresence(open: boolean): { mounted: boolean; "data-state": "open" | "closed" } {
  return { mounted: usePresence(open, "--dropdown-close-dur"), "data-state": open ? "open" : "closed" };
}

export { menuOrigin } from "../core/menu-origin";

/** A MENU_PANEL row: 32px, the 20px lead slot (ItemLead or a 20px avatar)
 *  then the label on the menu's one x (12px), the hover wash as the
 *  keyboard highlight (`data-highlighted` on the active row, aria-selected
 *  for a listbox). The DropdownMenuItem's own face, for a hand-built row. */
export const MENU_ROW = itemClass;

/** The fixed 20px leading slot (ItemLead). `undefined` draws no slot;
 *  anything else — `null` included — reserves it, so a lead-less row in a
 *  menu of leads still starts on their edge. Not with `asChild`: the slot
 *  would be a second child of the one element radix merges into. */
interface Lead { lead?: ReactNode }

/** The row's content: the lead slot (when asked for) before the words. An
 *  item without a lead passes its children through untouched, so `asChild`
 *  keeps its single child. */
function withLead(lead: ReactNode | undefined, children: ReactNode): ReactNode {
  return lead === undefined ? children : <><ItemLead>{lead}</ItemLead>{children}</>;
}

/** A row's label apart from its keys: DropdownMenuShortcut children stand
 *  in the shortcut column, everything else is the label. */
function splitShortcut(children: ReactNode): { label: ReactNode[]; keys: ReactNode[] } {
  const label: ReactNode[] = [];
  const keys: ReactNode[] = [];
  for (const child of Children.toArray(children)) {
    if (isValidElement(child) && child.type === DropdownMenuShortcut) keys.push(child);
    else label.push(child);
  }
  return { label, keys };
}

export interface DropdownMenuItemProps extends ComponentProps<typeof Primitive.Item>, Lead {
  /** A plain row in a menu that holds a checkbox row: its label starts on
   *  the checkbox row's label x (the tick's column), so the rows read as
   *  one list. */
  inset?: boolean;
  /** A second line under the label, in --t-meta predicate ink (the row's
   *  description, not its name). It spans the row from the label's x to
   *  the row's end, under the shortcut column too, truncating at the end
   *  (polish loop 5, K5-10: the branch hint showed 19 of 46 characters). */
  hint?: ReactNode;
  /** A reference the row names — a key ("ACM-1"), a branch — on the
   *  label's line right after the label in --t-id faint ink, never in the
   *  shortcut column (K5-10). */
  reference?: ReactNode;
  /** A destructive verb (A2.9): its words in the bug red, the kit danger
   *  button's and TextAction `danger`'s ink; a confirm follows it. */
  danger?: boolean;
}

export function DropdownMenuItem({ className, inset, lead, hint, reference, danger = false, children, ...props }: DropdownMenuItemProps) {
  // The row's frame and its ONE ink, the body's or the bug red (G26-3).
  const face = menuRow(danger);
  const hintId = useId();
  const ref = reference !== undefined && reference !== null && reference !== false && reference !== "";
  if (hint == null && !ref) return <Primitive.Item className={cn(face, inset && "pl-7", className)} {...props}>{withLead(lead, children)}</Primitive.Item>;
  const { label, keys } = splitShortcut(children);
  const line = (
    <span className="kit-menu-line flex min-w-0 items-center gap-2">
      <span className="min-w-0 truncate">{label}</span>
      {ref ? <span className="kit-menu-ref shrink-0 [font:var(--t-id)] text-faint">{reference}</span> : null}
    </span>
  );
  if (hint == null) {
    return (
      <Primitive.Item className={cn(face, inset && "pl-7", className)} {...props}>
        {lead !== undefined ? <ItemLead>{lead}</ItemLead> : null}
        <span className="flex min-w-0 flex-1 items-center">{line}</span>
        {keys}
      </Primitive.Item>
    );
  }
  // Two grid rows: line one holds the lead, the label (the ONE menu label
  // face, --t-meta 400 body ink, as an unhinted row's: the deeper round,
  // D346 and G9 — a hinted row once labelled at 14/500, so "Copy branch
  // name" outweighed "Copy link" in one menu), its reference and the keys in
  // their column; the hint (--t-meta faint) runs under them from the label's x.
  return (
    <Primitive.Item className={cn(face, "kit-menu-hinted grid min-h-12 items-center gap-x-3 gap-y-0", lead !== undefined ? "grid-cols-[var(--sp-5)_minmax(0,1fr)_auto]" : "grid-cols-[minmax(0,1fr)_auto]", inset && "pl-7", className)} aria-describedby={hintId} {...props}>
      {lead !== undefined ? <span className="flex items-center self-center"><ItemLead>{lead}</ItemLead></span> : null}
      <span className="kit-menu-label min-w-0 [font:var(--t-meta)]">{line}</span>
      <span className="flex items-center justify-end">{keys}</span>
      <span id={hintId} aria-hidden="true" className={cn("min-w-0 truncate [font:var(--t-meta)] text-faint", lead !== undefined ? "col-start-2 col-end-4" : "col-span-2")}>{hint}</span>
    </Primitive.Item>
  );
}

export function DropdownMenuSubTrigger({ className, ...props }: ComponentProps<typeof Primitive.SubTrigger>) {
  return <Primitive.SubTrigger className={cn(itemClass, className)} {...props} />;
}

export function DropdownMenuCheckboxItem({ className, lead, children, ...props }: ComponentProps<typeof Primitive.CheckboxItem> & Lead) {
  return (
    <Primitive.CheckboxItem className={cn(itemClass, "pl-7", className)} {...props}>
      {/* aria-hidden: the tick is state, already spoken through aria-checked —
          in the name it would prefix every checked item ("Streamer mode" prefixed by the tick). */}
      <span className="absolute left-2 inline-flex size-4 items-center justify-center" aria-hidden="true">
        <Primitive.ItemIndicator><Check size={12} /></Primitive.ItemIndicator>
      </span>
      {withLead(lead, children)}
    </Primitive.CheckboxItem>
  );
}

export function DropdownMenuRadioItem({ className, lead, children, ...props }: ComponentProps<typeof Primitive.RadioItem> & Lead) {
  return (
    <Primitive.RadioItem className={cn(itemClass, className)} {...props}>
      {withLead(lead, children)}
      {/* The chosen row reads by the kit ChosenMark in the end slot (P25-G2,
          D346): the words start on the menu's x like every other item —
          never an accent dot (pm loop 7: red only where it matters). */}
      <span className="ml-auto inline-flex" aria-hidden="true">
        <Primitive.ItemIndicator><ChosenMark /></Primitive.ItemIndicator>
      </span>
    </Primitive.RadioItem>
  );
}

export function DropdownMenuLabel({ className, ...props }: ComponentProps<typeof Primitive.Label>) {
  return <Primitive.Label className={cn(MENU_LABEL, className)} {...props} />;
}

export function DropdownMenuSeparator({ className, ...props }: ComponentProps<typeof Primitive.Separator>) {
  return <Primitive.Separator className={cn(MENU_SEPARATOR, className)} {...props} />;
}

/** A row's trailing note. Keys ("⌘C", "⌘ ⇧ C", "Ctrl+K") print as kit Kbds
 *  and are paint only, so a shortcut never renames its row; any other words
 *  ("live sessions") stay a quiet mono note, read with the row as before.
 *  Keys step back on a finger (`.kbd-hint`): nobody there can press them
 *  (the task's More menu printed Copy branch name's chord on a phone,
 *  vt-2728). */
export function DropdownMenuShortcut({ className, children, ...props }: ComponentProps<"span">) {
  const keys = typeof children === "string" && isKeys(children) ? splitKeys(children) : null;
  if (!keys) return <span className={cn("ml-auto [font:var(--t-id)] text-vk-muted-foreground", className)} {...props}>{children}</span>;
  return (
    <span aria-hidden="true" className={cn("kbd-hint ml-auto flex shrink-0 items-center gap-1", className)} {...props}>
      {keys.map((k, i) => <Kbd key={i}>{k}</Kbd>)}
    </span>
  );
}

/** A key combo, not a word: a modifier glyph, a named key, or one character. */
function isKeys(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && t.length <= 12 && (/[⌘⇧⌥⌃↵⏎⌫⎋]/.test(t) || /^(Ctrl|Alt|Shift|Cmd|Esc|Enter|Tab)(?:[\s+].*)?$/.test(t) || [...t].length === 1);
}

/** "⌘⇧K" → ⌘ · ⇧ · K, "Ctrl+K" / "Ctrl K" → Ctrl · K, "Esc" stays one key:
 *  the leading modifier glyphs peel off, the rest is the key. */
function splitKeys(text: string): string[] {
  const t = text.trim();
  if (/[\s+]/.test(t)) return t.split(/[\s+]+/).filter(Boolean);
  const keys: string[] = [];
  let rest = t;
  while (rest.length > 1 && "⌘⇧⌥⌃".includes(rest[0]!)) {
    keys.push(rest[0]!);
    rest = rest.slice(1);
  }
  return rest ? [...keys, rest] : keys;
}
