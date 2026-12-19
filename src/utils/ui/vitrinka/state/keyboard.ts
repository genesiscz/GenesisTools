// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/pm/state/keyboard.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The keyboard map (Track 2 contract): `.` actions palette · `j/k` move
// focus · `e` edit (open) · `a` assign · `i` assign me · `m`
// move (state) · `w` watch · `esc` back one hop, then close. `c` · ⇧C are the shell's
// one create door (core/compose.ts), answered in place by the project app.
// Single-key chords never fire inside an input, a textarea, a
// contenteditable or an open radix layer — and never take a key an element has already handled or that the platform owns (Enter
// activates the focused control; see isTaskRowTarget). ⌘K belongs to the
// SHELL's spotlight (audit round 2 caught two palettes stacked on one
// chord); the PM actions palette answers `.` and ⌘⇧P.
//
// The keys are ONE table (`PM_KEYS`, pm real world loop 8, F49): the
// bindings below match events against it and the ? sheet
// (components/shortcut-sheet.tsx) prints it, so the sheet can never drift
// from the keys. A menu row that has a key prints it from the same table
// (shortcut-sheet.tsx `keyWords`, beside the sheet in its lazy chunk), in
// the platform's own modifiers — ⌘⇧. on a Mac, Ctrl+Shift+. elsewhere,
// never ⌘ beside Ctrl (F176).
//
// Jira's letters mean one thing everywhere (vt-2459, D331): A assigns, on a
// row and inside an open task in every panel mode — the modal card is the
// task's own host, not a foreign layer — and E on an open task edits its
// title. A card's settle verb is therefore ⇧A (`settle`, card-keys.ts), so a
// Jira hand pressing A on a gated task never approves the gate by accident.
import { useEffect } from "react";

/** Where a key works, as the sheet groups it. */
export type KeyScope = "views" | "drawer" | "anywhere";

/** One key: its chords (a single key, or `mod+shift+.` — `mod` is ⌘ on a
 *  Mac and Ctrl elsewhere), what it does, where. A key that acts on the
 *  focused row AND on the open task names both scopes, so the sheet lists
 *  it under each. */
export interface KeyBinding {
  chords: readonly string[];
  label: string;
  scope: KeyScope | readonly KeyScope[];
}

export const PM_KEYS = {
  next: { chords: ["j", "ArrowDown"], label: "Next task", scope: "views" },
  prev: { chords: ["k", "ArrowUp"], label: "Previous task", scope: "views" },
  open: { chords: ["e", "Enter"], label: "Open the focused task", scope: "views" },
  assign: { chords: ["a"], label: "Assign", scope: ["views", "drawer"] },
  assignMe: { chords: ["i"], label: "Assign to me", scope: ["views", "drawer"] },
  move: { chords: ["m"], label: "Move to a state", scope: ["views", "drawer"] },
  // Watch (VIT-3357 D10): the explicit choice of a task's news, never a view.
  watch: { chords: ["w"], label: "Watch or stop watching", scope: ["views", "drawer"] },
  edit: { chords: ["e"], label: "Edit the title", scope: "drawer" },
  // The card's top-bar verbs (card-keys.ts), while focus is in that card.
  settle: { chords: ["shift+a"], label: "Approve, mark done or accept what waits", scope: "drawer" },
  decline: { chords: ["d"], label: "Decline the draft", scope: "drawer" },
  select: { chords: ["x"], label: "Select for a bulk change", scope: "views" },
  actions: { chords: ["."], label: "Actions on the focused task", scope: "views" },
  search: { chords: ["/"], label: "Search this list", scope: "views" },
  walk: { chords: ["j", "k"], label: "Next or previous task", scope: "drawer" },
  copyBranch: { chords: ["mod+shift+."], label: "Copy the git branch name", scope: "drawer" },
  escape: { chords: ["Escape"], label: "Back one step, then close", scope: "drawer" },
  palette: { chords: ["mod+shift+p"], label: "Actions palette", scope: "anywhere" },
  help: { chords: ["?"], label: "These keys", scope: "anywhere" },
} as const satisfies Record<string, KeyBinding>;

export type KeyId = keyof typeof PM_KEYS;

/** The knock that opens the ? sheet without the key (the palette's
 *  "Keyboard shortcuts" row): the sheet's lazy chunk owns its state, so a
 *  caller asks on the window, never imports the sheet to open it. */
export const SHORTCUTS_EVENT = "vt:pm-shortcuts";
export const openShortcutSheet = (): void => void window.dispatchEvent(new Event(SHORTCUTS_EVENT));

/** Does `event` press `chord`? A single key takes no ⌘/Ctrl/⌥ (⇧ is the
 *  key's own: `?`); a modifier chord wants exactly its modifiers. */
export function matchesChord(event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">, chord: string): boolean {
  const parts = chord.split("+");
  const key = parts.pop() ?? "";
  const mod = parts.includes("mod"), shift = parts.includes("shift"), alt = parts.includes("alt");
  const meta = event.metaKey || event.ctrlKey;
  if (!parts.length) return !meta && !event.altKey && event.key === key;
  if (meta !== mod || event.altKey !== alt || event.shiftKey !== shift) return false;
  // ⇧ changes the key a layout reports ("." becomes ">"): the code is the tell.
  if (key === ".") return event.key === "." || event.key === ">" || event.code === "Period";
  return event.key.toLowerCase() === key.toLowerCase();
}

/** The binding a plain key press names among `ids`, else null. */
export function keyOf(event: KeyboardEvent, ids: readonly KeyId[]): KeyId | null {
  return ids.find((id) => PM_KEYS[id].chords.some((c) => matchesChord(event, c))) ?? null;
}

export interface KeyboardHandlers {
  palette?: () => void;
  actions?: () => void;
  next?: () => void;
  prev?: () => void;
  open?: () => void;
  /** E with a task open: its title takes focus. Absent, E opens. */
  edit?: () => void;
  assign?: () => void;
  assignMe?: () => void;
  move?: () => void;
  /** W: watch the focused row (or the open task), or stop watching it. */
  watch?: () => void;
  escape?: () => void;
  select?: () => void;
}

/** Chrome that activates ITSELF on Enter — the platform contract every one
 *  of these relies on. */
const SELF_ACTIVATING = "button, a[href], summary, input, select, textarea, [role=tab], [role=menuitem], [role=menuitemradio], [role=menuitemcheckbox], [role=option], [role=checkbox], [role=switch], [role=link], [contenteditable=true]";

/** Is Enter on this element "open the focused task"? Only when focus is on a
 *  task row that carries no activation of its own. Enter used to mean that
 *  UNCONDITIONALLY, and `run()` preventDefaults — so Enter stopped activating
 *  every native button, link, tab, menu item and <summary> on the surface,
 *  which then answered Space and nothing else (round-7 audit: the board's
 *  fold toggles). `e` keeps the unconditional meaning; Enter falls through
 *  untouched everywhere but a bare task row. */
export function isTaskRowTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.matches(SELF_ACTIVATING)) return false;
  return !!target.closest("[data-task-id]");
}

/** Where j/k puts focus on a task row: the row itself when it takes focus
 *  (a sortable row carries dnd-kit's tabIndex, a calendar entry is a
 *  button), else its title control — the Brief's and Record › QA's rows are
 *  bare `role=row` divs, and focus on the title keeps Enter opening the task. */
export function rowFocusTarget(row: HTMLElement | null): HTMLElement | null {
  if (!row || row.matches("button, a[href], [tabindex]:not([tabindex='-1'])")) return row;
  return row.querySelector<HTMLElement>(".pm-row-title") ?? row;
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  // A native <dialog> (the image zoom over ui/react/lightbox) carries
  // no role attribute: its Esc is the dialog's own cancel, never the panel's.
  // A confirmation (kit Confirm, a Radix alertdialog) is a modal layer too.
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || !!target.closest("dialog, [cmdk-root], [role=dialog], [role=alertdialog], [role=menu], [role=listbox]");
}

/** Does a single key landing on `target` stand down? `isTypingTarget`'s rule,
 *  except the open task's own card (`[data-record-host]`): in the Focus modal
 *  that card IS a `role=dialog`, and treating it as a foreign layer left
 *  A / I / M / E dead there (vt-2459). A field, a menu, a palette or a dialog
 *  nested in the card still keep their keys — the nearest layer decides.
 *  The shared `isTypingTarget` stays as it is: Intake, the board and the
 *  Escape branch below read it, and the card owns its own Esc
 *  (kit RecordHost). */
export function blocksSingleKey(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement) || !isTypingTarget(target)) return false;
  if (target.isContentEditable || target.matches("input, textarea, select")) return true;
  return !target.closest("dialog, [cmdk-root], [role=dialog], [role=alertdialog], [role=menu], [role=listbox]")?.matches("[data-record-host]");
}

/** The single keys the views' map answers, in the table's words. `edit`
 *  leads `open` (both are E): with a task open E edits it, else it opens. */
const VIEW_KEYS: readonly KeyId[] = ["actions", "next", "prev", "edit", "open", "assign", "assignMe", "move", "watch", "select"];

export function useKeyboardMap(handlers: KeyboardHandlers, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: KeyboardEvent) => {
      const meta = event.metaKey || event.ctrlKey;
      if (PM_KEYS.palette.chords.some((c) => matchesChord(event, c))) {
        if (handlers.palette) {
          event.preventDefault();
          handlers.palette();
        }
        return;
      }
      if (event.key === "Escape") {
        // radix dismisses its layers on a CAPTURE-phase document listener and
        // prevents default; by the time this bubble listener runs the target
        // may already be detached — the flag is the reliable tell.
        if (event.defaultPrevented) return;
        // An open modal <dialog> (the image zoom) owns Esc — the
        // rest of the document is inert, and focus can sit on <body> after
        // a walk disabled the control that held it.
        // A floating layer (a popover, a menu, a listbox) or its open trigger
        // owns its Escape too: radix dismisses it on this same document
        // listener, registered after ours, so the target is the only tell.
        const inLayer = event.target instanceof Element && !!event.target.closest("[data-radix-popper-content-wrapper], [role=menu], [role=listbox], [aria-haspopup][aria-expanded=true]");
        if (handlers.escape && !inLayer && !isTypingTarget(event.target) && !document.querySelector("dialog[open]")) handlers.escape();
        return;
      }
      if (meta || event.altKey || blocksSingleKey(event.target)) return;
      const run = (fn?: () => void) => {
        if (!fn) return;
        event.preventDefault();
        fn();
      };
      // The table names the key; Enter opens only a bare task row (it
      // activates every other control natively).
      switch (keyOf(event, VIEW_KEYS)) {
        case "actions": return run(handlers.actions);
        case "next": return run(handlers.next);
        case "prev": return run(handlers.prev);
        case "edit": return run(handlers.edit ?? handlers.open);
        case "open": return event.key !== "Enter" || isTaskRowTarget(event.target) ? run(handlers.open) : undefined;
        case "assign": return run(handlers.assign);
        case "assignMe": return run(handlers.assignMe);
        case "move": return run(handlers.move);
        case "watch": return run(handlers.watch);
        case "select": return run(handlers.select);
        default: return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handlers, enabled]);
}
