// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/collection/pin-toggle.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The long pickers' pin (vt-2541 D11, the parent picker vt-2636): ONE toggle
// at a row's end, shared by the Combobox (assignee, labels) and the
// TaskPicker (the parent), so every Pinned group is pinned from the same
// control. It is quiet until the row is in hand (the active row, its own
// focus; always on a finger), named by what it does ("Pin Dana"), never
// a pick: its click, its Enter and its press stay off the row. One row is in
// hand at a time, the list's active one (a pointer's move makes its row
// active): CSS hover is no second signal, since a wheel under a resting
// pointer or an arrow key with the pointer parked parts the two and two rows
// showed a toggle (vt-2636). A toggle that does not show takes no press
// either: the click lands on its row, the pick the person sees. A full group
// (`refused`) says why on the toggle and pins nothing, so nobody presses
// toward a pin the server would refuse.
// The row that carries one stamps `PIN_ROW` (the group the toggle's
// visibility reads); a row without one in a list of toggles keeps the
// toggle's place (`PinSlot`), so the rows' end glyphs share their columns.
// The host calls `usePinFocus` on its list, so a row a toggle moved to
// another group shows where it landed, and a toggle pressed from the
// keyboard keeps focus while its row moves; one clicked hands focus to the
// search field. The toggles are ONE tab stop, the active row's: Tab from
// the search reaches it, the next Tab leaves the list, and an arrow on a
// toggle moves the stop, and focus, with the active row (vt-2636).
// e2e: the toggles are buttons named "Pin <words>" / "Unpin <words>".
import { useCommandState } from "cmdk";
import { useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import { cn } from "../core/cn";
import { scrollMotion } from "../core/motion";
import { IconButton } from "../atoms/button";
import { Pin } from "../atoms/icons";

/** Recent shows five at most (vt-2541 D11): enough to reach the usual
 *  picks, few enough that the rest still starts above the fold. */
export const RECENT_MAX = 5;

/** The class a row carrying a toggle wears: the toggle shows while it is
 *  the active row. */
export const PIN_ROW = "group/pin-row";

/** The toggle's place on a row that carries none, in a list whose other rows
 *  do ("Unassigned" among people): an empty box of the toggle's width (the
 *  sm IconButton's: 28, 44 on a finger), so the chosen check stands in one
 *  column on every row and the toggles in the next (vt-2636). */
export function PinSlot() {
  return <span aria-hidden="true" className="w-[var(--ctl-h-sm)] shrink-0 pointer-coarse:min-w-11" />;
}

/** What a host's list does after a toggle's press. */
export interface PinFocus {
  /** `toggle` was pressed: its row shows wherever the press moves it, and a
   *  key's press (`byKey`) keeps focus on its toggle. */
  pressed: (toggle: HTMLButtonElement, byKey: boolean) => void;
}

/** The picker's search field, from anything inside its list. */
const searchOf = (el: Element) => el.closest("[cmdk-root]")?.querySelector<HTMLInputElement>("[cmdk-input]") ?? null;

/** A toggle moves its row to another group, which remounts the row and its
 *  toggle: far from where it was pressed (pinned from the foot of a long
 *  list, it lands under Pinned at the head), nothing on screen said the
 *  press took. Once the row stands in its new place, the list scrolls the
 *  least that shows it, for every input (vt-2636), a frame later: the list
 *  re-highlights a row of its own as the moved one remounts and scrolls to
 *  THAT row in the same frame, which would undo ours. A row that stays (a
 *  query typed) or leaves the list moves nothing.
 *  The remount would also drop focus to the body and the keyboard lose its
 *  place. A toggle pressed by key is remembered for as long as focus stays
 *  on its item's toggle: a refused write moves the row back after the first
 *  move, so every remount that drops focus to the body hands it to the
 *  item's toggle again, in whichever group it now stands. An item gone from
 *  the list hands focus to the search. Focus the person moved elsewhere, or
 *  a closed list, forgets it; the list stays open (vt-2541).
 *  Runs after every render of the host that owns `list`. */
export function usePinFocus(list: RefObject<HTMLElement | null>): PinFocus {
  const refocus = useRef<string>(undefined);
  const press = useRef<{ value: string; node: HTMLButtonElement; pinned: boolean }>(undefined);
  useLayoutEffect(() => {
    const root = list.current;
    if (!root) {
      refocus.current = press.current = undefined;
      return;
    }
    const find = (value: string) => [...root.querySelectorAll<HTMLButtonElement>("button[data-pin-value]")].find((b) => b.dataset.pinValue === value);
    let shown = false;
    const was = press.current;
    if (was) {
      const toggle = find(was.value);
      // The same toggle, unflipped: the write has not landed yet.
      if (!(toggle === was.node && toggle.hasAttribute("data-pinned") === was.pinned)) {
        press.current = undefined;
        if (toggle && toggle !== was.node) {
          shown = true;
          const row = toggle.closest<HTMLElement>("[cmdk-item]") ?? toggle;
          // Its whole group when the list can hold it, so the heading says
          // where the row went (a row alone at the list's head reads as
          // nowhere); else the row.
          requestAnimationFrame(() => {
            if (!row.isConnected) return;
            const group = row.closest<HTMLElement>("[cmdk-group]");
            const fits = !!group && group.offsetHeight <= root.clientHeight;
            (fits ? group : row).scrollIntoView({ block: "nearest", behavior: scrollMotion() });
          });
        }
      }
    }
    const want = refocus.current;
    if (!want) return;
    const toggle = find(want);
    const active = document.activeElement;
    if (toggle && active === toggle) return;
    if (active && active !== document.body) {
      refocus.current = undefined;
      return;
    }
    if (toggle) toggle.focus({ preventScroll: shown });
    else {
      refocus.current = undefined;
      searchOf(root)?.focus({ preventScroll: true });
    }
  });
  return useMemo(() => ({
    pressed: (node, byKey) => {
      const value = node.dataset.pinValue ?? "";
      press.current = { value, node, pinned: node.hasAttribute("data-pinned") };
      if (byKey) refocus.current = value;
    },
  }), []);
}

/** The keys that move a cmdk list's active row (its vim pairs too). */
const moves = (e: { key: string; ctrlKey: boolean }) =>
  e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Home" || e.key === "End" || (e.ctrlKey && /^[jknp]$/.test(e.key));

export interface PinToggleProps {
  /** The row's value: what `usePinFocus` finds the toggle by again. */
  value: string;
  /** The row's words the toggle's name carries ("Pin <words>"). */
  words: string;
  pinned: boolean;
  /** Why an unpinned row cannot be pinned (a full group): said on the
   *  toggle, which then does nothing. */
  refused?: string;
  focus: PinFocus;
  onPin: (pin: boolean) => void;
}

export function PinToggle({ value, words, pinned, refused: full, focus, onPin }: PinToggleProps) {
  const refused = pinned ? undefined : full;
  // The one tab stop among the toggles: the active row's (the row the
  // list's own value names, the cmdk item's `value`, which this one shares).
  const active = useCommandState((s) => s.value === value);
  return (
    <IconButton
      size="sm"
      aria-label={`${pinned ? "Unpin" : "Pin"} ${words}`}
      icon={<Pin size={14} />}
      data-pinned={pinned || undefined}
      data-pin-value={value}
      aria-disabled={refused ? true : undefined}
      tip={refused}
      tabIndex={active ? 0 : -1}
      onClick={(e) => {
        // The toggle is not the row: never a pick, never a close.
        e.preventDefault();
        e.stopPropagation();
        if (refused) return;
        // A key's click (detail 0) keeps focus on the toggle; a mouse's
        // hands focus to the search at once, whether or not the row moves,
        // so typing lands in the field and Enter picks (vt-2636): a toggle
        // left focused took the typing nowhere, turned Enter into an unpin,
        // and, remounted by a move, opened its tip away from the pointer.
        // A finger's lets focus go: a focused field would raise the
        // on-screen keyboard. Every press shows its row where it moves.
        const key = e.detail === 0;
        if (!key && (e.nativeEvent as Partial<PointerEvent>).pointerType !== "touch") searchOf(e.currentTarget)?.focus({ preventScroll: true });
        focus.pressed(e.currentTarget, key && e.currentTarget === document.activeElement);
        onPin(!pinned);
      }}
      // Enter on the toggle presses the toggle: the list's own Enter would
      // pick the active row and close, and its preventDefault would swallow
      // the button's click (vt-2541). An arrow on a toggle moves the list's
      // active row as it does from the search; focus follows to that row's
      // toggle (or the search, on a row with none) once the list moved,
      // and only while nothing else took focus meanwhile.
      onKeyDown={(e) => {
        if (e.key === "Enter") e.stopPropagation();
        else if (moves(e)) {
          const from = e.currentTarget;
          const root = from.closest("[cmdk-root]");
          requestAnimationFrame(() => {
            const now = document.activeElement;
            if (!root || (now && now !== from && now !== document.body)) return;
            (root.querySelector<HTMLElement>('[cmdk-item][data-selected="true"] button[data-pin-value]') ?? searchOf(root))?.focus({ preventScroll: true });
          });
        }
      }}
      // Its press goes on up the page, never stopped: the popover marks a
      // press inside it on the way down and clears the mark on the way up
      // (radix's dismissable layer), so a stopped press left the mark set
      // and the next tap outside counted as inside (vt-2636).
      // Quiet until the row is in hand: shown on the active row and on its
      // own focus, never on hover (see the header); a finger has no row in
      // hand, so always. Unshown, it takes no press. -my-2 keeps the 28 box
      // inside the row's own pitch.
      className={cn(
        "-my-2 shrink-0 pointer-events-none opacity-0",
        "group-data-[selected=true]/pin-row:pointer-events-auto group-data-[selected=true]/pin-row:opacity-100",
        "focus-visible:pointer-events-auto focus-visible:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
        pinned && "text-vk-foreground",
        refused && "cursor-default text-faint",
      )}
    />
  );
}
