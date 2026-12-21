// Copied from vitrinka/internal/web/src/kit/collection/combobox.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Popover + Command composed into the property picker every task property
// uses (state · priority · assignee · type · sprint · labels): a quiet
// trigger, a searchable list, and an engine-level "Other…" row so a value
// off the vocabulary (a new assignee name) is never hard-blocked. The list
// opens with the active row on the current value, so Enter keeps it.
//
// A long picker (assignee, labels) passes `groups` (vt-2541 D11): a Pinned
// group on top, then Recent (five at most), then the rest in the caller's
// order, which never moves; an item stands in one group only. Typing gives
// the groups way to one flat result list, so a search finds everything;
// clearing it shows the caller's order again. A
// row's end carries the long pickers' one pin toggle (pin-toggle.tsx: quiet
// until the row is in hand, always on a touch screen) whose name says what
// it does ("Pin Dana"); a row that cannot be pinned keeps the toggle's place
// empty, so the chosen check stands in one column down the list.
// e2e: the toggles are buttons named "Pin <words>" / "Unpin <words>".
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { cn } from "../core/cn";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, commandGroupHeadings } from "../layout/command";
import { Popover, PopoverContent, PopoverTrigger } from "../atoms/popover";
import { ChosenMark } from "../atoms/chosen-mark";
import { ChevronDown } from "../atoms/icons";
import { PIN_ROW, PinSlot, PinToggle, RECENT_MAX, usePinFocus } from "./pin-toggle";
import { pickerTrigger } from "../core/picker-trigger";
import { FOCUS_RING } from "../core/focus";
import { edgeRoom, type EdgeRoom } from "../core/edge-room";
import { useHeldSide } from "../core/held-side";
import { useKeyboardUp } from "../core/media";
import { sectionOptions } from "../core/sections";
import { wordFilter } from "../core/word-match";

/** The room a list opened from `trigger` keeps: edgeRoom(), and when the
 *  trigger sits in a dialog above its footer actions (`[data-toast-clear]`,
 *  the band a notice lifts above too), the bottom also clears that footer
 *  by 8px. Radix then flips a low field's list above it, or shortens it,
 *  instead of hanging it over CANCEL and Create with the C of one peeking
 *  beside its edge (vt-1730). Here, not in edge-room.ts: that module rides
 *  the PM initial payload, the property pickers do not. */
function roomFrom(trigger: Element | null): EdgeRoom {
  const room = edgeRoom();
  const footer = trigger?.closest('[role="dialog"]')?.querySelector("[data-toast-clear]");
  if (!trigger || !footer) return room;
  const top = footer.getBoundingClientRect().top;
  // The screen's foot is the visual viewport's, which radix clips to: with
  // the keyboard up the layout viewport runs on under it, and a clearance
  // read off window.innerHeight counted the keyboard's height a second time.
  // A footer under the keyboard covers nothing.
  const view = window.visualViewport;
  const foot = view ? view.offsetTop + view.height : window.innerHeight;
  if (top <= trigger.getBoundingClientRect().bottom || top >= foot) return room;
  return { ...room, bottom: Math.max(room.bottom, Math.ceil(foot - top) + 8) };
}

export interface ComboOption {
  value: string;
  label: ReactNode;
  /** The row's fixed 20px lead (ItemLead): a dot, a glyph, a person; the
   *  trigger paints it before the picked value's words too. */
  lead?: ReactNode;
  keywords?: string[];
  hint?: ReactNode;
  /** The heading this row stands under ("Members", "Agents"): sections
   *  stand in first-seen order under Pinned and Recent, a row of none
   *  under `groups.rest`. */
  section?: string;
  /** Offered only once the typed text finds it (a name on tasks that is no
   *  member's, vitr:dec/6hpvmz4): out of the list at rest unless it is the
   *  current value, pinned or recent. Found, it stands under its `section`
   *  below every other match, with the free-text row. */
  searchOnly?: boolean;
  /** Shown, never picked: its `hint` says why (DESIGN § Offer only what
   *  can succeed — a choice the door refuses stands disabled with its
   *  reason). The kit's one such row (TaskPicker's refused row): the
   *  arrows reach it, a screen reader hears "Cannot be picked: <hint>",
   *  its words dim and its reason does not; neither a press nor ↵ chooses
   *  it. */
  disabled?: boolean;
}

/** The long pickers' groups (vt-2541 D11): the values, never the rows, so
 *  the caller's vocabulary stays the ONE source of how an option looks. A
 *  value no option carries is skipped: the caller makes every pin and
 *  recent pick an option (the people options name each one), and a label
 *  picker leaves out the labels already on the task. */
export interface ComboGroups {
  /** Pinned values, in pin order. */
  pinned: readonly string[];
  /** Recently picked values, newest first; five at most show. */
  recent: readonly string[];
  /** The heading over everything else ("Everyone", "All labels"). */
  rest: string;
  /** The row's pin toggle; absent, no row carries one. */
  onPin?: (value: string, pin: boolean) => void;
  /** Which rows offer the toggle (default: every non-empty value: the empty
   *  option, "Unassigned" or "No sprint", is a clear, never a pick to keep). */
  pinnable?: (value: string) => boolean;
  /** Why nothing more can be pinned ("Ten pinned already: unpin one
   *  first"): an unpinned row's toggle says so and does nothing, so nobody
   *  presses toward a pin the server would refuse. */
  full?: string;
}

export { RECENT_MAX } from "./pin-toggle";

/** The options split into Pinned, Recent and the rest: each option once, in
 *  the first group that holds it; the rest keeps the caller's order. */
export function groupOptions<O extends { value: string }>(options: readonly O[], groups: Pick<ComboGroups, "pinned" | "recent">): { pinned: O[]; recent: O[]; rest: O[] } {
  const byValue = new Map<string, O>();
  for (const o of options) if (!byValue.has(o.value)) byValue.set(o.value, o);
  const taken = new Set<string>();
  const take = (values: readonly string[], max: number) => {
    const out: O[] = [];
    for (const v of values) {
      const o = byValue.get(v);
      if (!o || taken.has(v) || out.length >= max) continue;
      taken.add(v);
      out.push(o);
    }
    return out;
  };
  const pinned = take(groups.pinned, Infinity);
  const recent = take(groups.recent, RECENT_MAX);
  return { pinned, recent, rest: options.filter((o) => !taken.has(o.value)) };
}

/** The free-text row's value prefix. */
const CUSTOM = "__custom__";

/** The filter of a picker that takes free text (the Combobox's
 *  `allowCustom`, the PeoplePicker's `onOther`): the pickers' word search
 *  (core/word-match) without its slips, so every typed word must stand,
 *  folded for case and diacritics, in one of the row's `words`. cmdk's
 *  scorer is fuzzy, so scattered letters ranked an unrelated row ("planning"
 *  for "api") above the free-text row and Enter took it (vt-2541);
 *  punctuation keeps its meaning ("1.3" never finds 13). The free-text row
 *  (its value starts with `freeText`) carries the typed text, so it
 *  outranked every match ("an" put it between Ana Novak and Dana Mala): it
 *  scores the smallest positive number, shown and last, and the first match
 *  is the row Enter picks. */
export function literalFilter(freeText: string, words: (value: string, keywords: readonly string[]) => readonly string[]) {
  const strict = wordFilter(words, false);
  return (value: string, search: string, keywords: string[] = []): number => (value.startsWith(freeText) ? Number.MIN_VALUE : strict(value, search, keywords));
}

/** `filter` with the search-only rows, named by
 *  their cmdk values, ranked under every other match: cmdk orders its groups
 *  by their best row, so the group holding them stands last. */
export function searchOnlyLast(values: ReadonlySet<string>, filter: (value: string, search: string, keywords?: string[]) => number) {
  return (value: string, search: string, keywords?: string[]): number => filter(value, search, keywords) * (values.has(value) ? 1e-3 : 1);
}

/** The words a row's toggle names: the label when it is words, else the value. */
const wordsOf = (o: ComboOption) => (typeof o.label === "string" ? o.label : o.value);

export interface ComboboxProps {
  value: string;
  options: ComboOption[];
  /** Called with the picked value; the list closes. Return true when the
   *  pick moved focus to a control it opened (an action menu's pick, the
   *  Add menu's): the picker then leaves focus there instead of handing it
   *  back to its trigger. */
  onChange: (value: string) => unknown;
  label: string;
  placeholder?: string;
  searchPlaceholder?: string;
  /** Free text becomes a value ("Other" escape hatch). */
  allowCustom?: boolean;
  /** The free-text row's words before the typed text, when taking it does
   *  more than keep an off-list value: a label picker's "Create label".
   *  Default "Other:". */
  customWords?: string;
  /** Why typed text cannot be a value ("Use a number like 1.5 or 1,5"), or
   *  undefined when it can: the Other row gives way to this announced line,
   *  so a value the caller would drop is never offered. */
  customError?: (query: string) => string | undefined;
  /** Whether typed text is offered as a value at all, silently: a search
   *  that may also be one (a people picker taking an outside address)
   *  offers the free-text row only once the text is one, and says nothing
   *  while it is still a search. */
  customWhen?: (query: string) => boolean;
  disabled?: boolean;
  className?: string;
  renderValue?: (option: ComboOption | undefined, value: string) => ReactNode;
  /** A ⌄ after the default trigger's words: for a picker that stands alone
   *  as a heading-sized control (the sprint pane), where nothing else says
   *  the words open a list. Off for property rows, whose row says it. */
  chevron?: boolean;
  /** default: the picker trigger · quiet (polish loop 6, K6-18, P134):
   *  Select quiet's face — a value in a cell, no box, the cell's full width,
   *  the chevron at the cell's end on hover and focus; disabled, the same
   *  face at rest without the chevron. */
  trigger?: "default" | "quiet";
  /** Pinned and Recent above the rest (vt-2541): the long pickers only;
   *  a short fixed list (state, priority, type) never takes groups. */
  groups?: ComboGroups;
  /** What any pick does, said before it (the composer's Project: what goes
   *  to another project): one caption line under the search, which
   *  describes it, so a reader hears it as the list opens. */
  note?: string;
  children?: ReactNode;
}

export function Combobox({ value, options, onChange, label, placeholder = "—", searchPlaceholder = "Search…", allowCustom, customWords = "Other:", customError, customWhen, disabled, className, renderValue, chevron, trigger: face = "default", groups, note, children }: ComboboxProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  // The room the list keeps (roomFrom), read as it opens.
  const trigger = useRef<HTMLButtonElement>(null);
  const [room, setRoom] = useState<EdgeRoom>();
  // The search field summons the keyboard after the list has opened: the
  // room is read again once it is up (the tab bar is gone, the screen ends
  // at the keyboard) and once it is down.
  const keyboard = useKeyboardUp();
  useEffect(() => { if (open) setRoom(roomFrom(trigger.current)); }, [keyboard, open]);
  // A pick that moved focus elsewhere keeps it there through the close.
  const moved = useRef(false);
  const choose = (v: string) => { moved.current = onChange(v) === true; setOpen(false); setQuery(""); };
  const current = options.find((o) => o.value === value);
  // One lead anywhere reserves the slot on every row, so the words align.
  const leads = options.some((o) => o.lead !== undefined);
  const typed = allowCustom && query.trim() && (!customWhen || customWhen(query.trim())) && !options.some((o) => o.value.toLowerCase() === query.trim().toLowerCase());
  const invalid = typed ? customError?.(query.trim()) : undefined;
  const custom = typed && !invalid;
  // A row is found by its value, its label or a keyword, every typed word
  // in one of them (core/word-match); with free text strictly (literalFilter,
  // vt-2541), without it forgiving one slip or letters in order.
  const labels = new Map(options.map((o) => [o.value || "∅", typeof o.label === "string" ? o.label : ""]));
  const texts = (v: string, keywords: readonly string[]) => [v, labels.get(v) ?? "", ...keywords];
  const found = allowCustom ? literalFilter(CUSTOM, texts) : wordFilter(texts);
  const quiet = new Set(options.flatMap((o) => (o.searchOnly ? [o.value || "∅"] : [])));
  const filter = quiet.size ? searchOnlyLast(quiet, found) : found;
  const pinnedSet = new Set(groups?.pinned ?? []);
  const idle = !query.trim();
  // Groups only while nothing is typed and something is pinned or recent:
  // a search reads one flat list, and a picker with neither reads as before.
  const split = groups && idle ? groupOptions(options, groups) : undefined;
  const sections = split && (split.pinned.length || split.recent.length) ? split : undefined;
  // At rest a search-only row is out of the list, unless the person already
  // holds it: the picked value stays under its heading, and a pin or a
  // recent pick, the person's own, in its group above (vt-2541 D11). Typed,
  // the search-only rows stand apart, last.
  const rest = (sections ? sections.rest : options).filter((o) => !o.searchOnly || (idle && o.value === value));
  const sought = idle ? [] : options.filter((o) => o.searchOnly);
  // The caller's own headings stand at rest; typed, only the search-only
  // rows keep theirs.
  const named = idle && rest.some((o) => o.section !== undefined);
  const soughtHeading = sought[0]?.section;
  const pinnable = groups?.onPin ? (groups.pinnable ?? ((v: string) => v !== "")) : undefined;
  const ids = useId();
  // A keyboard-pressed toggle keeps focus while its row changes group.
  const list = useRef<HTMLDivElement>(null);
  // Holds the side it opened on, and above its row its search field, while
  // a query shortens the list (core/held-side, vt-2636).
  const held = useHeldSide();
  const pinFocus = usePinFocus(list);
  // (GenesisTools) One pass over the options, where a search per row made a long picker quadratic.
  const positions = new Map(options.map((o, index) => [o, index]));
  const row = (o: ComboOption) => {
    const pinned = pinnedSet.has(o.value);
    const toggles = !!pinnable?.(o.value);
    // A row with a toggle is named by its words alone, never "Dana Pin
    // Dana": the option keeps the name it had before the toggle came.
    const wordsId = toggles ? `${ids}-${positions.get(o) ?? -1}` : undefined;
    return (
      <CommandItem
        key={o.value || "∅"}
        value={o.value || "∅"}
        /* cmdk searches value + keywords only: an id-valued option
           (a sprint, a category) is found by its words. */
        keywords={o.keywords ?? (typeof o.label === "string" ? [o.label] : undefined)}
        lead={leads ? (o.lead ?? null) : undefined}
        // Shown, never picked (the TaskPicker's refused row, vt-9731): no
        // onSelect, so neither a press nor ↵ chooses it, yet the arrows
        // reach it and its reason is its description; only its words dim.
        onSelect={o.disabled ? undefined : () => choose(o.value)}
        className={pinnable ? PIN_ROW : undefined}
        aria-labelledby={wordsId}
        aria-description={o.disabled && typeof o.hint === "string" ? `Cannot be picked: ${o.hint}` : undefined}
      >
        {/* A hint sits UNDER its label, never beside it: side by side in a
            240 px popover a long hint truncated the label to nothing
            (the eve-* trigger rows painted only their consequence). */}
        <span id={wordsId} className="flex min-w-0 flex-1 flex-col">
          <span className={cn("truncate", o.disabled && "opacity-50")}>{o.label}</span>
          {/* A disabled row says its reason once, as its description: out
              of the name its words give it (TaskPicker's refused row). */}
          {o.hint ? <span aria-hidden={o.disabled || undefined} className="whitespace-normal [font:var(--t-caption)] text-vk-muted-foreground">{o.hint}</span> : null}
        </span>
        {o.value === value ? <ChosenMark /> : null}
        {/* A row that cannot be pinned keeps the toggle's place (vt-2636):
            the chosen check stood at the row's end on "Unassigned" and a
            toggle's width before it on a chosen person, two columns for one
            mark. */}
        {toggles ? <PinToggle value={o.value} words={wordsOf(o)} pinned={pinned} refused={groups?.full} focus={pinFocus} onPin={(pin) => groups?.onPin?.(o.value, pin)} /> : pinnable ? <PinSlot /> : null}
      </CommandItem>
    );
  };
  const freeText = (
    <CommandItem value={`${CUSTOM}${query}`} onSelect={() => choose(query.trim())}>
      <span className="flex-1 truncate">{customWords} “{query.trim()}”</span>
    </CommandItem>
  );
  return (
    <Popover open={open} onOpenChange={(o) => { if (o) setRoom(roomFrom(trigger.current)); setOpen(o); if (!o) setQuery(""); }}>
      <PopoverTrigger asChild ref={trigger}>
        {children ?? (face === "quiet" ? (
          <button
            type="button"
            disabled={disabled}
            aria-label={label}
            className={cn("kit-combo-quiet flex h-[var(--row-prop)] w-full min-w-0 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left [font:var(--t-ui)] text-vk-foreground disabled:cursor-default", FOCUS_RING, !value && "text-faint", className)}
          >
            {renderValue ? renderValue(current, value) : (
              <>
                {value && current?.lead ? <span className="inline-flex flex-none" aria-hidden="true">{current.lead}</span> : null}
                <span className="min-w-0 truncate">{value ? (current?.label ?? value) : placeholder}</span>
              </>
            )}
            {disabled ? null : <ChevronDown size={12} aria-hidden="true" className="kit-combo-chevron ml-auto shrink-0 text-faint" />}
          </button>
        ) : (
          <button
            type="button"
            disabled={disabled}
            aria-label={label}
            className={cn(
              pickerTrigger,
              "text-left [font:var(--t-meta)]",
              !value && "text-vk-muted-foreground",
              className,
            )}
          >
            {/* An unset value reads as the verb that sets it ("pick a sprint"),
                never as the empty option's own label ("no sprint"). */}
            {renderValue ? renderValue(current, value) : (
              <>
                {value && current?.lead ? <span className="inline-flex flex-none" aria-hidden="true">{current.lead}</span> : null}
                <span className="truncate">{value ? (current?.label ?? value) : placeholder}</span>
              </>
            )}
            {chevron ? <ChevronDown size={12} className="shrink-0 text-faint" /> : null}
          </button>
        ))}
      </PopoverTrigger>
      {/* One scroller (vt-2541): the popover is capped at the room Radix
          measures and scrolled on its own, so a search row plus a list at
          its own cap overran it, the last row ended on the border and a
          wheel on the outer box took the search out of view. A column whose
          Command may shrink (min-h-0) leaves the search row whole and hands
          the list what is left, the list the only box that scrolls. */}
      <PopoverContent className="flex w-[240px] flex-col p-0" collisionPadding={room} side={held.side} style={held.style}
        onCloseAutoFocus={(e) => { if (moved.current) { moved.current = false; e.preventDefault(); } }}>
        {/* One Escape closes the picker from anywhere inside it (vt-2636):
            a focused pin toggle's tip is a layer of its own above the
            popover's, and took the first Escape for itself. */}
        <Command ref={held.ref} filter={filter} defaultValue={current ? current.value || "∅" : undefined} className={cn("min-h-0", (sections || named || soughtHeading) && commandGroupHeadings)} onKeyDown={(e) => { if (e.key === "Escape") { setOpen(false); setQuery(""); } }}>
          <CommandInput value={query} onValueChange={setQuery} placeholder={searchPlaceholder} aria-invalid={invalid ? true : undefined} aria-describedby={note ? `${ids}-note` : undefined} className="h-[var(--row-group)] [font:var(--t-meta)]" />
          {/* Outside the listbox: a refusal is not an option, and it stays
              up while a near-match row is still offered below it. */}
          {invalid ? <p role="alert" className="m-0 border-b border-hairline px-3 py-2 [font:var(--t-caption)] text-[var(--danger)]">{invalid}</p> : null}
          {note ? <p id={`${ids}-note`} className="m-0 border-b border-hairline px-3 py-2 [font:var(--t-caption)] text-vk-muted-foreground">{note}</p> : null}
          {/* cmdk sorts the rows' DOM by score while a search is held and
              never restores it when the search is cleared: the list remounts
              between searching and not, so a cleared search reads in the
              caller's order again (a delivery's own project first, vt-2739). */}
          <CommandList key={query ? "found" : "all"} ref={list}>
            {invalid ? null : <CommandEmpty>{allowCustom ? "Type to add" : "No match"}</CommandEmpty>}
            {sections?.pinned.length ? <CommandGroup heading="Pinned">{sections.pinned.map(row)}</CommandGroup> : null}
            {sections?.recent.length ? <CommandGroup heading="Recent">{sections.recent.map(row)}</CommandGroup> : null}
            {named ? sectionOptions(rest, groups?.rest).map((s) => (
              <CommandGroup key={s.heading} heading={s.heading || undefined}>{s.rows.map(row)}</CommandGroup>
            )) : (
              <CommandGroup heading={sections ? groups?.rest : undefined}>
                {rest.map(row)}
                {custom && !sought.length ? freeText : null}
              </CommandGroup>
            )}
            {/* What the search alone finds, and the free text beside it: a
                typed name is one of them, never a row among the members. */}
            {sought.length ? (
              <CommandGroup heading={soughtHeading}>
                {sought.map(row)}
                {custom ? freeText : null}
              </CommandGroup>
            ) : null}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
