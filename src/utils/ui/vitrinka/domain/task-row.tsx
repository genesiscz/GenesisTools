// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/domain/task-row.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// TaskRow (editorial-ui P19; Vitrinka for Teams D9, D12; PM page grammar
// § 5, polish loop 1 P2–P4): the ONE row painter wherever tasks are listed,
// harvested from the PM list row (pm/components/task-row.tsx TaskRowView and
// app.css .pm-list-row / .pm-row-*) and the kit DataTable's row open.
//
// The anatomy, on ONE column template every list shares (--row-col-*):
//   lead 16 (the state dot; a checkbox at the same x; or an empty kept slot)
//   · type 16 (the glyph, or an expand caret; always kept) · key 64 (--t-id)
//   · the title (1fr, --t-ui 500) with its tags line clipped whole-or-gone
//   · the trailing cells the list declares, as ONE group of fixed-width
//   cells in the canonical order (state · epic · pts · pri · due · who ·
//   reporter · assignee · last — polish loop 8: state follows the title),
//   so every row's group is the same width,
//   every column lines up within and across sections, and an empty cell
//   keeps its slot — while a column blank on every row of the page drops
//   with its head (`liveColumns`, polish loop 6 K6-1). `add` is the
//   quick-add row of the list. Slots are 8px apart; the row bleeds its hover ground 8px each side
//   so the lead sits on the page edge and every title starts at one x (404
//   at 1440). Narrow containers drop cells by UNNAMED container query on the
//   list (≤760 last and due hide, reporter/assignee shrink to the avatar;
//   ≤620 pts and state — polish loop 3, P94; ≤520 the tags hide and pri
//   shows its glyph; ≤420 the key), so any sized ancestor list drops them
//   too. A 24px gutter stands between the title zone and the first
//   cell (P127), and `select` puts the kit check face in the lead slot.
//
// Polish loop 8 (K8-6, § L8 § 5, P333, P334, P94, P343, P357): ONE SLOT MAP
// PER PLACE. State follows the title, so a section that implies it
// (`TaskList implied`) lends its track to the title — the cell group is
// right-anchored, so collapsing its LEADING cell moves nothing to its right;
// any other implied cell renders blank in its kept slot. A head over a
// column no row fills, or one the filter or grouping implies, prints blank
// (`TaskListHead blank`), with no glyph. In a two-line row every cell
// stands on the title's first line box. ≤620px the state keeps its own 16px
// slot right of the title with the dot alone (never the hang slot, never the
// gutter); ≤760px the reporter drops before the assignee; a hang list's
// band bleeds a symmetric 8px (the pick hangs in the gutter outside it).
//
// A row without columns (no `columns` on it or its TaskList) keeps the
// earlier free form — dot · key · title · up to three set `meta` values —
// for the lists that have not moved onto the template yet (bugs, the desk,
// the QA tab, People).
//
// Unify (DESIGN.md § Rows, the x-set): ONE GEOMETRY. The lead box is the
// 20px type slot (--row-col-type) at the region's 0, the key at +28
// (--x-lead: the box and 8), the title at +100 (--x-value: 28 + the 64px key
// + 8), the cells on the template after a 24px gutter, each its own `cell`
// region. The pick (`select`) TAKES the lead box on hover, focus, while
// ticked and while the list selects; the glyph returns when it clears. A row
// with no state cell keeps its state dot hung in the gutter before the edge
// (not drawn inside a card). Every list stands on the one map with one-line
// titles. The free form stands its dot, key and title on the
// same three x's. TaskList moves its rows as one (kit/core/row-motion):
// insert, remove and reorder on the --row-* clock.
//
// - The title is the row's one tab stop and its name: a real link with
//   `href` (⌘-click, copy link and the router all see a link) whose PLAIN
//   click calls `onOpen` instead when both are given (D9: a row click lays
//   the peek, a modified click leaves); a button with `onOpen` alone.
// - A press anywhere else on the row that is not itself a control opens it
//   the same way (kit/core/row-press); a text selection is never an open.
// - `selected` is the task open beside the list (L3 --surface-2 under body
//   ink, aria-current — never the accent, pm real world loop 6); `focused`
//   is the keyboard cursor (the hover ground). One `.kit-row` rule paints
//   hover, focus and selection (app.css).
// - `actions` overlay the row's end on hover and focus (`.kit-row-actions`),
//   never a reserved column; always on for a coarse pointer. Polish loop 5
//   (K5-16, P130, P95): they overlay the row's END — the last cells, as
//   wide as the verbs or `actionsWidth` (a row without cells: the title
//   column's last `actionsWidth`) — so the title never relayouts on hover
//   or selection (loop 4's reveal reserve is gone) and a cell they do not
//   cover stays in reach (the Backlog's points set in place, D84), and
//   a `selected` row (its card open in the drawer) shows none: the drawer's
//   bar is its verbs' home. `leadSlot="none"` drops the lead column (K4-4,
//   a relation row: the type glyph on the edge, the key 24px after).
// - ONE state mark per row (K5-16): a list that declares the `state` cell
//   prints the row's dot beside its word there (the caller's word —
//   StateMark show="word", its hooks kept — after the dot, 8px apart) and
//   the lead slot paints no dot, only the checkbox; a blank state cell (its
//   section implies the state) shows neither. Without a state cell the dot
//   leads as before. The dot is paint: the key and the state's word
//   describe the title, so its name stays the title alone ("Fix the login
//   redirect").
// - TaskList semantics="list" gives list/listitem; "table" gives
//   table/row/cell (the PM lists, whose acts read cells).
// e2e: `getByRole("list", {name}).getByRole("link"|"button", {name: title})`.
import { createContext, useContext, useId, useMemo, useRef, useState, type CSSProperties, type HTMLAttributes, type MouseEvent, type ReactNode, type Ref } from "react";
import { cn } from "../core/cn";
import { pressRow, titleLinkClick } from "../core/row-press";
import { useRowMotion } from "../core/row-motion";
import { Age, trailing } from "../collection/values";
import { CHECK } from "../core/check";
import { ArrowDown, ArrowUp, Person } from "../atoms/icons";
import { KICKER_FACE } from "../atoms/text";
import { useQuickAdd, type QuickAdd } from "./quick-add";
import { StateDot } from "./state-dot";
import type { TaskOption } from "./task";

/** A row's task: the title may be a node (a RelationRow's), the rest the
 *  TaskOption's own fields. */
export type RowTask = Pick<TaskOption, "key" | "stateWord" | "stateColour"> & { title: ReactNode };

/** The trailing cells, in the ONE canonical order a list picks from. State
 *  follows the title (polish loop 8, K8-6a — amends K6-1c's "the epic
 *  leads"), so a section-implied state lends its track to the title and the
 *  epic is a column, never a tag. */
export type TaskColumn = FixedTaskColumn | `field:${string}`;
/** The kit's own columns; `field:<key>` is a project's custom field (a view's
 *  display document, prompt views), standing after them in the order named. */
type FixedTaskColumn = "state" | "epic" | "sprint" | "type" | "pts" | "pri" | "due" | "who" | "reporter" | "assignee" | "updated" | "created" | "labels" | "progress" | "env" | "age" | "last";
/** The canonical order. The deeper round (A1.1) adds the Table's columns:
 *  `sprint` (--row-col-sprint, its glyph in the 20 lead box, the name at
 *  +28), `type` (--row-col-kind, its word), `updated` and `created`
 *  (--row-col-stamp, the key voice, faint). */
export const TASK_COLUMNS: readonly FixedTaskColumn[] = ["state", "epic", "sprint", "type", "pts", "pri", "due", "who", "reporter", "assignee", "updated", "created", "labels", "progress", "env", "age", "last"];
/** A display document's columns (prompt views): `labels` (--row-col-labels,
 *  the names), `progress` (--row-col-progress, the key voice: children
 *  done, checklist and gates ticked), `env` (--row-col-env), `age`
 *  (--row-col-age) and a custom field (--row-col-field). */
const isFieldColumn = (id: string): id is `field:${string}` => id.startsWith("field:");

const isTaskColumn = (id: string | undefined): id is TaskColumn => !!id && ((TASK_COLUMNS as readonly string[]).includes(id) || isFieldColumn(id));

/** A list's cells in the canonical order, whatever order they were named in. */
export const inColumnOrder = (columns: readonly TaskColumn[]): TaskColumn[] => {
  const fixed: TaskColumn[] = TASK_COLUMNS.filter((c) => columns.includes(c));
  const fields = [...new Set(columns.filter(isFieldColumn))];
  const last = fixed.indexOf("last");
  return last < 0 ? [...fixed, ...fields] : [...fixed.slice(0, last), ...fields, "last"];
};
/** A list's cells as the caller named them (a view's display document,
 *  prompt views: "as table with estimate, due, reporter"), each once. */
const inNamedOrder = (columns: readonly TaskColumn[]): TaskColumn[] => [...new Set(columns)];

/** One row's cell values, as a page reads them before it paints. */
export type CellValues = Partial<Record<TaskColumn, unknown>>;

const blankCell = (v: unknown) => v === null || v === undefined || v === false || v === "";

/** Columns come from content (polish loop 6, K6-1b, § 5): a column whose
 *  value is blank (null, undefined, false, "") on EVERY row drops with its
 *  head; the rest keep the canonical order. Pass the union of every section
 *  of the page (or a switching list's whole loaded set), so sections share
 *  their x and no column moves between segments. `keep` (polish loop 8,
 *  K8-6d): columns that stay whatever the rows hold — one the active filter
 *  or grouping implies keeps its slot (under a blank head), so nothing
 *  moves when Mine or "Filed by you" toggles or the tab changes. */
export function liveColumns<C extends TaskColumn>(columns: readonly C[], rows: readonly CellValues[], keep?: readonly C[]): C[] {
  return inColumnOrder(columns).filter((c) => keep?.includes(c as C) || rows.some((r) => !blankCell(r[c]))) as C[];
}

type Semantics = "list" | "table";

interface ListShape {
  columns?: readonly TaskColumn[];
  /** The columns stand in the order the caller named them. */
  ordered?: boolean;
  /** The cells the list's section implies (K8-6b), blank on every row. */
  implied?: readonly TaskColumn[];
  semantics: Semantics;
  /** A row of the list CAN ring: every row keeps the ring's end slot. */
  ring?: boolean;
}

/** How a cell of the list's `columns` stands under `implied` (K8-6b):
 *  "lead" — implied AND every cell before it implied, so its track goes to
 *  the title; "blank" — implied, its slot kept; undefined — painted. */
function impliedAs(columns: readonly TaskColumn[], implied: readonly TaskColumn[] | undefined, id: TaskColumn): "lead" | "blank" | undefined {
  if (!implied?.includes(id)) return undefined;
  const at = columns.indexOf(id);
  return columns.slice(0, at).every((c) => implied.includes(c)) ? "lead" : "blank";
}

const TaskListShape = createContext<ListShape | null>(null);

/** The quick-add row (polish loop 6, K6-1e): a row of the list itself,
 *  around the kit's one inline-create field (QuickAdd, VIT-2500). */
export interface TaskListAdd extends QuickAdd {
  /** Titles on their way: each a placeholder row until the caller drops it. */
  pending?: readonly string[];
  /** The host's type choice in the row's type cell (an epic's workspace
   *  files a story, a task or a bug, VIT-2499): the 16px glyph that opens
   *  its menu, on the x every row's type glyph stands on. Absent: blank. */
  type?: ReactNode;
  /** On the <form> (the specs read "quick-add"). */
  "data-e2e"?: string;
}

export interface TaskListProps {
  "aria-label": string;
  /** The trailing cells every row of the list shows (canonical order). */
  columns?: readonly TaskColumn[];
  /** Cells this section implies on every row (polish loop 8, K8-6b): they
   *  render blank. An implied cell that LEADS the cell group (state, by the
   *  canonical order) gives its track to the title — the title spans it and
   *  every cell after keeps its x (the group is right-anchored); a later
   *  implied cell keeps its slot, blank. Its head prints blank through
   *  `TaskListHead blank`. */
  implied?: readonly TaskColumn[];
  /** list (default): list/listitem · table: table/row/cell. */
  semantics?: Semantics;
  /** A selection is being made: every row shows its checkbox. */
  selecting?: boolean;
  /** A row of this list can ring (`unseen`): every row reserves the
   *  ring's end slot after its age, so the ages stand on one x (C, Home
   *  Up next), as ItemList `ring` does. */
  ring?: boolean;
  /** The quick-add row after the rows (K6-1e). */
  add?: TaskListAdd;
  /** false: the rows never move as one (a list that animates its rows
   *  itself). Default true: insert, remove and reorder on the --row-*
   *  clock (kit/core/row-motion). */
  motion?: boolean;
  /** false: new rows appear immediately without disabling rank/removal feedback. */
  enter?: boolean;
  /** The lead (glyph · key · title) holds at its scroller's start while
   *  the cells scroll sideways under it (Work › Table, D363). */
  pin?: boolean;
  /** The columns stand in the order named, not the canonical one: a view's
   *  display document names its own (prompt views). Rows and head alike. */
  ordered?: boolean;
  children: ReactNode;
  className?: string;
  "data-e2e"?: string;
}

/** The list every TaskRow stands in: names itself for e2e and a reader, and
 *  is the inline-size container its rows drop cells by. */
export function TaskList({ "aria-label": label, columns, implied, semantics = "list", selecting, ring = false, add, motion = true, enter = true, pin = false, ordered = false, children, className, "data-e2e": e2e }: TaskListProps) {
  const key = columns ? columns.join(" ") : "";
  const impliedKey = implied ? implied.join(" ") : "";
  const host = useRef<HTMLDivElement>(null);
  useRowMotion(host, { off: !motion, enter });
  // The columns' words are the shape's identity: a caller's fresh array of
  // the same columns re-renders no row.
  const shape = useMemo<ListShape>(() => ({ columns: columns ? (ordered ? inNamedOrder(columns) : inColumnOrder(columns)) : undefined, ordered, implied: impliedKey ? (impliedKey.split(" ") as TaskColumn[]) : undefined, semantics, ring }), [key, columns === undefined, impliedKey, semantics, ring, ordered]);
  return (
    <TaskListShape.Provider value={shape}>
      <div ref={host} role={semantics === "table" ? "table" : "list"} aria-label={label} className={cn("kit-tasks relative flex min-w-0 flex-col", className)} data-selecting={selecting || undefined} data-pin={pin || undefined} data-e2e={e2e}>
        {children}
        {add ? <TaskAdd add={add} /> : null}
      </div>
    </TaskListShape.Provider>
  );
}

/** The quick-add row on the .kit-task grid: lead, type and key kept empty,
 *  the kit's quick-add field in the title column (Enter adds and clears,
 *  Escape drops the draft, then leaves), its token chips after it. Each
 *  pending title paints as a placeholder row (the title in the faint ink,
 *  the cells empty) above it until the caller drops it. TaskList `add`
 *  ends the list with it; a windowed list places it as a row of its own
 *  (the Table, after its open rows). */
export function TaskAdd({ add }: { add: TaskListAdd }) {
  const shape = useContext(TaskListShape);
  const columns = shape?.columns;
  const implied = shape?.implied;
  const table = shape?.semantics === "table";
  const quick = useQuickAdd(add);
  const chipped = !!add.tokens?.chips.length;
  const role = table ? "row" : "listitem";
  const cellRole = table ? "cell" : undefined;
  const empty = (
    <>
      <span role={cellRole} aria-hidden="true" className="kit-task-type" />
      <span role={cellRole} aria-hidden="true" className="kit-task-key" />
    </>
  );
  const cells = <span className="kit-task-cells flex items-center gap-x-2">{columns?.map((id) => <span key={id} role={cellRole} className="kit-cell" data-cell={id} data-region="cell" data-implied={impliedAs(columns, implied, id)} />)}</span>;
  return (
    <>
      {add.pending?.map((t, i) => (
        <div key={`${i}:${t}`} role={role} className="kit-row kit-task kit-task-pending relative -mx-2 grid min-h-[var(--row-list)] items-center gap-x-2 px-2" aria-busy="true">
          {empty}
          <span role={cellRole} className="kit-task-title flex min-w-0 items-center"><span className="min-w-0 truncate [font:var(--t-ui)] font-medium text-faint">{t}</span></span>
          {cells}
        </div>
      ))}
      <form
        role={role}
        className="kit-row kit-task kit-task-add relative -mx-2 grid min-h-[var(--row-list)] items-center gap-x-2 px-2"
        data-e2e={add["data-e2e"]}
        // A refused add's subject (failWrite: the form shakes, P21-M6).
        data-add={add.label}
        onSubmit={quick.submit}
      >
        {add.type ? (
          <>
            <span role={cellRole} className="kit-task-type relative flex h-4 w-[var(--row-col-type)] items-center">{add.type}</span>
            <span role={cellRole} aria-hidden="true" className="kit-task-key" />
          </>
        ) : empty}
        {/* With chips to show, the field takes the blank cells' room too:
            the words and what they set read on one line. */}
        <span role={cellRole} className={cn("kit-task-title flex min-w-0 items-center", chipped && "col-span-2")}>{quick.field}</span>
        {chipped ? null : cells}
      </form>
    </>
  );
}

/** The epic in its column (K6-1c): the epic glyph in the cell's 20px lead
 *  box and the name in the caption voice at +28 (the cell's x-set), one
 *  line, truncating. */
export function EpicCell({ glyph, name }: { glyph: ReactNode; name: string }) {
  return (
    <span className="kit-epic-cell inline-flex min-w-0 items-center gap-2 [font:var(--t-caption)] text-vk-muted-foreground">
      <span aria-hidden="true" className="flex w-[var(--row-col-type)] shrink-0 items-center [&_svg]:size-4">{glyph}</span>
      <span className="min-w-0 truncate">{name}</span>
    </span>
  );
}

/** One named column over a TaskList's cells. */
export interface TaskListColumn<K extends string = string> {
  /** Its name, said once over the values. */
  label: string;
  /** The cell it heads: a TaskColumn takes the template's width. A free id
   *  (with a `className` width) names a legacy column's cells (`data-col`). */
  id?: TaskColumn | (string & {});
  /** A legacy width class ("w-16"): a head of free-form rows. */
  className?: string;
  /** The order a press on the name asks for; none, and the name is plain. */
  sortKey?: K;
  /** The values read from the right (an age). */
  align?: "end";
  /** The column's menu (filter, hide), after the name. */
  menu?: ReactNode;
}

export interface TaskListHeadProps<K extends string> {
  columns: readonly TaskListColumn<K>[];
  sort?: K;
  onSort?: (key: K) => void;
  /** The way `sort` runs. Without it the arrow points down, as before. */
  direction?: "ascending" | "descending";
  "aria-label"?: string;
  /** The title slot's head ("Title", sortable where the list sorts by it):
   *  every multi-column task list labels it, so the band starts where the
   *  row's subject starts (polish loop 8, K8-6g). */
  title?: ReactNode;
  /** Heads printed blank while their slot stays (polish loop 8, K8-6c): a
   *  column no row under the band fills, or one the page's filter or
   *  grouping implies. A blank `who` prints no person glyph. */
  blank?: readonly TaskColumn[];
  /** A pick for every loaded row (Work › Table's select-all), in the
   *  head's lead box over the rows' picks; `indeterminate` while some,
   *  not all, are ticked. */
  select?: { checked: boolean; indeterminate?: boolean; onChange: (checked: boolean) => void; label: string };
  className?: string;
  "data-e2e"?: string;
}

/** The container width at or under which a cell's NAME is gone (its cell
 *  dropped, or its words shrunk to nothing beside a glyph) — the rows'
 *  container drops in app.css; 0: never (the avatar column keeps its cell). */
const NAME_GONE_AT: Record<FixedTaskColumn, number> = { epic: 760, sprint: 760, type: 620, state: 520, pts: 620, pri: 520, due: 760, who: 0, reporter: 760, assignee: 760, updated: 760, created: 760, labels: 760, progress: 760, env: 760, age: 760, last: 760 };
const nameGoneAt = (id: TaskColumn): number => (isFieldColumn(id) ? 760 : NAME_GONE_AT[id]);

/** The names over a TaskList's cells (pm real world loop 7, F119; grammar
 *  § 5): ONE column-head voice — mono --t-kicker caps in the faint ink, the
 *  sorted head in body ink with its arrow — --row-table tall over a
 *  --hairline (on the content edge), in the rows' own geometry: lead, type
 *  and key blank, the title's slot, then each cell's name on its cell's x.
 *  A sortable name is a button, pressed while it is the order (the list is
 *  a list, not a table, so the pressed state says what aria-sort would).
 *  Mount it right above its TaskList: it is its own container, so its
 *  names drop with the cells. Columns with a legacy `className` width keep
 *  the free form.
 *
 *  Polish loop 2 (P84): a column with `label: ""` heads its slot with an
 *  empty cell (a cell its section already implies); a column's menu glyph
 *  rides inside its own cell's width, never in the gap; and once the
 *  container has dropped every NAMED cell, the head row hides with them
 *  (no empty band under a drawer). A head whose cell shrank to its glyph
 *  (NAME_GONE_AT; app.css) prints nothing in its kept slot: its menu glyph
 *  never stands without the name that says what it opens.
 *
 *  Polish loop 7 (K7-22b, P295): the `reporter` column heads as the word
 *  "Reporter" (`{ id: "reporter", label: "Reporter", sortKey }`), sortable
 *  like any column, never an avatar-only slot with a private button; its
 *  cell keeps --sp-4 of air before a following person column (app.css). */
export function TaskListHead<K extends string>({ columns, sort, onSort, direction, "aria-label": label = "Sort by", title, blank, select, className, "data-e2e": e2e = "task-list-head" }: TaskListHeadProps<K>) {
  const listShape = useContext(TaskListShape);
  const legacy = columns.some((c) => c.className !== undefined || !isTaskColumn(c.id));
  const isBlank = (c: TaskListColumn<K>) => !!blank && isTaskColumn(c.id) && blank.includes(c.id);
  const name = (c: TaskListColumn<K>, box: string, attrs: Record<string, string | undefined>) => {
    const on = c.sortKey !== undefined && c.sortKey === sort;
    const key = c.id ?? c.label;
    // A blank head keeps its slot and prints nothing — no name, no menu, no
    // person glyph (polish loop 8, K8-6c: never a head over nothing).
    if (isBlank(c)) return <span key={key} className={box} {...attrs} data-blank="" />;
    // A column's glyph rides right after its name, inside its own cell
    // (polish loop 3, P84): the cell's spare width and the 8px gap stand
    // between it and the next name (≥16px at the template's widths).
    const menu = c.menu ? <span className="kit-head-menu flex shrink-0 items-center">{c.menu}</span> : null;
    // The avatars' column is headed by the person glyph on every list,
    // centred on the 20px avatar column (K6-1d).
    if (c.label === "") return <span key={key} className={box} {...attrs}>{menu ?? (c.id === "who" ? <span aria-hidden="true" className="kit-head-who inline-flex w-5 shrink-0 justify-center"><Person size={12} /></span> : null)}</span>;
    const words = <span className="kit-head-label truncate">{c.label}</span>;
    if (c.sortKey === undefined || !onSort) {
      return <span key={key} className={cn(box, menu && "gap-1")} {...attrs}>{words}{menu}</span>;
    }
    const sortKey = c.sortKey;
    return (
      <span key={key} className={cn(box, menu && "gap-1")} {...attrs}>
        <button type="button" aria-pressed={on} onClick={() => onSort(sortKey)}
          className={cn("inline-flex min-w-0 cursor-pointer items-center gap-1 rounded-[var(--r-check)] border-0 bg-transparent p-0 text-left [font:inherit] [letter-spacing:inherit] text-inherit hover:text-vk-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-vk-accent", c.align === "end" && "flex-row-reverse", on && "text-vk-foreground")}>
          {words}
          {/* GenesisTools: the head drew a down arrow for both ways of a sort; an ascending order now points up. */}
          {on ? direction === "ascending" ? <ArrowUp size={12} aria-hidden="true" className="shrink-0" /> : <ArrowDown size={12} aria-hidden="true" className="shrink-0" /> : null}
        </button>
        {menu}
      </span>
    );
  };
  if (legacy) {
    return (
      <div role="group" aria-label={label} className={cn("flex h-[var(--row-table)] items-center gap-2 border-0 border-b border-solid border-hairline", KICKER_FACE, className)} data-e2e={e2e}>
        <span aria-hidden="true" className="w-[var(--row-col-type)] shrink-0" />
        <span aria-hidden="true" className="w-[var(--row-col-key)] shrink-0" />
        <span className="min-w-0 flex-1">{title}</span>
        <span className="flex shrink-0 items-center gap-3">
          {columns.map((c) => name(c, cn("inline-flex min-w-0 shrink-0 items-center gap-1", c.align === "end" && "justify-end", c.className), { "data-col": c.id }))}
        </span>
      </div>
    );
  }
  const ids = columns.map((c) => c.id as TaskColumn);
  const shown = listShape?.ordered ? inNamedOrder(ids) : inColumnOrder(ids);
  const byId = new Map(columns.map((c) => [c.id as TaskColumn, c]));
  // The width the last named cell drops at: the head row hides there too.
  const named = shown.filter((id) => byId.get(id)?.label && !blank?.includes(id));
  const hideAt = title || !named.length ? 0 : Math.min(...named.map(nameGoneAt));
  return (
    <div className="kit-tasks-head min-w-0" data-hide-at={hideAt || undefined}>
      <div role="group" aria-label={label} className={cn("kit-task kit-task-head kit-rule relative -mx-2 grid h-[var(--row-table)] items-center gap-x-2 px-2", KICKER_FACE, className)} data-e2e={e2e}>
        {select ? (
          <span className="kit-task-type flex items-center">
            <input type="checkbox" className={CHECK} checked={select.checked} aria-label={select.label} ref={(el) => { if (el) el.indeterminate = !select.checked && !!select.indeterminate; }} onChange={(e) => select.onChange(e.currentTarget.checked)} />
          </span>
        ) : <span aria-hidden="true" className="kit-task-type" />}
        <span aria-hidden="true" className="kit-task-key" />
        <span className="kit-task-title flex min-w-0 items-center">{title}</span>
        <span className="kit-task-cells flex items-center gap-x-2">
          {shown.map((id) => {
            const c = byId.get(id);
            return c ? name(c, cn("kit-cell", c.align === "end" && "justify-end"), { "data-cell": id, "data-region": "cell" }) : null;
          })}
        </span>
      </div>
    </div>
  );
}

export interface TaskRowProps {
  task: RowTask;
  /** The lead slot: the state dot by default; false keeps the slot empty.
   *  With a `state` cell in the list the dot (this node, or the default)
   *  stands in that cell beside its word instead (K5-16). */
  lead?: ReactNode | false;
  /** The type slot (a 16px glyph or an expand button); always kept. */
  type?: ReactNode;
  /** The key cell; default `task.key`. */
  keyCell?: ReactNode;
  /** After the title, one line where each tag shows whole or not at all. */
  tags?: ReactNode;
  /** A quiet second line under the title; it describes the title. */
  note?: ReactNode;
  /** The cells, read against the list's columns. */
  cells?: Partial<Record<TaskColumn, ReactNode>>;
  /** Outside a TaskList: the row's own columns (inside one, the list's win). */
  columns?: readonly TaskColumn[];
  /** Outside a TaskList: listitem or row (inside one, the list's wins). */
  semantics?: "listitem" | "row";
  /** Free trailing values for a row without columns, in priority order;
   *  the first three SET ones show. */
  meta?: readonly (ReactNode | null | undefined | false | "")[];
  /** Replaces the title control (A1.1): an inline rename field on the
   *  title's +100 x, the row's other slots kept. */
  title?: ReactNode;
  /** A Quote hung under the title, on the title's x (C2.1): Home's Up next
   *  carrying the  that put the task there. */
  quote?: ReactNode;
  /** When it happened (C2.1): a kit Age at the row's end, after its cells. */
  at?: string | number | Date;
  /** News for the reader (C2.1): the title 600 and the unseen ring at the
   *  row's end. */
  unseen?: boolean;
  /** The row's verbs (IconButtons): revealed on hover and focus. */
  actions?: ReactNode;
  /** The overlay's least width (a token var, "var(--row-actions-verb)"):
   *  the verbs cover the row's end at least this wide, so what they stand
   *  over is hidden whole; the cells before it stay in reach. The title
   *  never gives width back (polish loop 5, K5-16). */
  actionsWidth?: string;
  /** @deprecated unify: one geometry (the type glyph or the pick in the
   *  lead box at 0, the key at +28, the title at +100). "none" still
   *  draws no hung state dot (a relation row); "keep" is ignored. */
  leadSlot?: "keep" | "none";
  /** The task's own `url`, as the server returned it. */
  href?: string;
  /** Opens the task in place (the peek); a modified click on `href` leaves. */
  onOpen?: () => void;
  /** The title took focus: the list moves its keyboard cursor here. */
  onFocus?: () => void;
  selected?: boolean;
  focused?: boolean;
  /** The row's checkbox is ticked (the lead shows it at rest). */
  checked?: boolean;
  /** The kit check face in the lead box (a native input on CHECK, polish
   *  loop 3 K3-6/K3-15): it takes the box on hover, focus, while ticked and
   *  while the list is selecting; the type glyph steps aside for it. */
  select?: { checked: boolean; onChange: (checked: boolean) => void; label: string };
  /** Outline depth: the title steps in INSIDE its cell, so columns hold. */
  indent?: number;
  /** The title control's accessible name, where its words are not it. */
  titleLabel?: string;
  className?: string;
  style?: CSSProperties;
  data?: Record<`data-${string}`, string | number | undefined>;
  rowRef?: Ref<HTMLDivElement>;
  /** Drag wiring (a sortable wrapper's attributes and listeners). */
  rowProps?: HTMLAttributes<HTMLDivElement>;
}

export function TaskRow({ task, lead, type, keyCell, tags, note, title: titleSlot, quote, at, unseen = false, cells, columns: ownColumns, semantics: ownSemantics, meta, actions, actionsWidth, leadSlot = "keep", href, onOpen, onFocus, selected, focused, checked: checkedProp, select, indent, titleLabel, className, style, data, rowRef, rowProps }: TaskRowProps) {
  const list = useContext(TaskListShape);
  const checked = select ? select.checked : checkedProp;
  const describe = useId();
  const noteId = useId();
  const title = useRef<HTMLAnchorElement & HTMLButtonElement>(null);
  const opens = Boolean(href || onOpen);
  const columns = list?.columns ?? (ownColumns ? inColumnOrder(ownColumns) : undefined);
  const table = list ? list.semantics === "table" : ownSemantics === "row";
  const cellRole = table ? "cell" : undefined;
  const onRow = opens ? (e: MouseEvent<HTMLDivElement>) => pressRow(e, { href, onOpen, title }) : undefined;
  const states = { "data-selected": selected || undefined, "data-focused": focused || undefined, "data-checked": checked || undefined, "data-unseen": unseen || undefined };
  // The row's end after its cells (C2.1): an Age, then the unseen ring.
  const age = at !== undefined && at !== "" ? <Age at={at} /> : null;
  const ringSlot = unseen || !!list?.ring;
  const tail = age || ringSlot ? (
    <span className={cn("kit-task-at flex shrink-0 items-center gap-2 [font:var(--t-id)] text-faint", ringSlot && "has-ring")}>
      {age}
      {ringSlot ? <span aria-hidden="true" className={cn("kit-item-ring size-2 shrink-0 rounded-full", unseen && "kit-unseen")} /> : null}
    </span>
  ) : null;
  const described = [describe, note && columns ? noteId : ""].filter(Boolean).join(" ");
  const pick = select ? (
    <span className="kit-lead-pick">
      <input type="checkbox" className={CHECK} checked={select.checked} aria-label={select.label} onChange={(e) => select.onChange(e.currentTarget.checked)} onClick={(e) => e.stopPropagation()} />
    </span>
  ) : null;

  const titleClass = cn(
    "pm-row-btn kit-task-name min-w-0 truncate rounded-[var(--r-check)] text-left [font:var(--t-ui)] text-vk-foreground no-underline outline-none",
    unseen ? "font-semibold" : "font-medium",
    "focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-vk-accent",
  );
  const titleProps = { ref: title, className: titleClass, "aria-describedby": described, "aria-current": selected ? ("true" as const) : undefined, "aria-label": titleLabel, onFocus };
  const name = titleSlot !== undefined && titleSlot !== null ? titleSlot : href ? (
    <a {...titleProps} href={href} onClick={titleLinkClick(onOpen)}>{task.title}</a>
  ) : onOpen ? (
    <button {...titleProps} type="button" onClick={onOpen}>{task.title}</button>
  ) : (
    <span className={titleClass} aria-describedby={described}>{task.title}</span>
  );
  const said = <span id={describe} className="sr-only">{[task.key, task.stateWord].filter(Boolean).join(" · ")}</span>;

  if (!columns) {
    // The free form: dot · key · title · up to three set values, on the
    // one slot map (unify): the dot in the 20px lead box at 0, the key at
    // +28 in its 64px, the title at +100; the one .kit-row rule paints its
    // hover, cursor and open grounds and its hairline.
    const shown = trailing<ReactNode>(meta ? [...meta] : []);
    return (
      <div
        ref={rowRef}
        role={table ? "row" : "listitem"}
        style={style}
        {...rowProps}
        className={cn(
          "kit-row kit-task-free relative -mx-2 flex min-h-[var(--row-list)] items-center gap-2 px-2",
          opens && "cursor-pointer",
          className,
        )}
        {...states}
        onClick={onRow}
        {...data}
      >
        <span className="kit-task-type relative flex h-4 w-[var(--row-col-type)] shrink-0 items-center">
          {lead === false ? null : lead !== undefined ? <span className="flex size-4 items-center justify-center">{lead}</span> : <StateDot colour={task.stateColour} k={task.stateWord} className="kit-lead-dot" />}
          {pick}
        </span>
        {/* The key's 64px: every title starts on one x whatever the key's length. */}
        <span className="w-[var(--row-col-key)] shrink-0 truncate whitespace-nowrap [font:var(--t-id)] text-faint">{keyCell ?? task.key}</span>
        <span className="flex min-w-0 flex-1 items-center" style={indent ? ({ paddingLeft: `calc(${indent} * 20px)` } as CSSProperties) : undefined}>
          {name}
          {said}
        </span>
        {shown.length ? (
          <span className="ml-4 flex shrink-0 items-center gap-2 [font:var(--t-caption)] text-faint">
            {shown.map((value, i) => <span key={i} data-region="cell" className="inline-flex min-w-0 items-center">{value}</span>)}
          </span>
        ) : null}
        {tail}
        {actions ? <span className="kit-row-actions" style={actionsWidth ? ({ "--row-actions-w": actionsWidth } as CSSProperties) : undefined}>{actions}</span> : null}
      </div>
    );
  }

  // ONE state mark per row (polish loop 5, K5-16, P130): where the list
  // declares the `state` cell the row's dot joins its word there (StateMark
  // both: the dot, 8px, the word) and the lead slot paints none — only the
  // checkbox, on hover, focus or selection. A blank cell (the section
  // implies the state) stays blank, dot and all (app.css). A relation row
  // (no lead slot) prints its state cell too (polish loop 6, K6-1a); a
  // caller's own StateMark both keeps its one dot there (app.css).
  //
  // Polish loop 8 (K8-6b, K8-6f): a cell the list's section `implied` is
  // blank — its dot too; leading the group it gives its track to the title
  // (app.css). Under 620px the state cell keeps its own 20px slot with the
  // dot alone, so the dot never comes back to the lead (or the gutter).
  //
  // Unify: without a state cell the dot hangs in the gutter before the
  // lead box (`.kit-task-lead`, app.css), never inside the x-set; the pick
  // takes the lead box itself (the type slot).
  const implied = list?.implied;
  const stateCell = columns.includes("state");
  const stateImplied = !!impliedAs(columns, implied, "state");
  const cellDot = !stateCell || stateImplied || cells?.state === undefined || cells?.state === null || cells?.state === false ? null
    : lead === undefined ? <StateDot colour={task.stateColour} k={task.stateWord} className="kit-cell-dot" />
    : lead === false ? null
    : <span className="kit-cell-dot flex shrink-0 items-center">{lead}</span>;
  const hungDot = stateCell || leadSlot === "none" || lead === false ? null
    : lead === undefined ? <StateDot colour={task.stateColour} k={task.stateWord} className="kit-lead-dot" /> : lead;
  return (
    <div
      ref={rowRef}
      role={table ? "row" : "listitem"}
      style={indent ? ({ ...style, "--depth": indent } as CSSProperties) : style}
      {...rowProps}
      className={cn(
        "kit-row kit-task relative -mx-2 grid min-h-[var(--row-list)] items-center gap-x-2 px-2",
        opens && "cursor-pointer",
        className,
      )}
      {...states}
      onClick={onRow}
      {...data}
    >
      {hungDot ? <span aria-hidden="true" className="kit-task-lead flex size-4 items-center justify-center">{hungDot}</span> : null}
      <span role={cellRole} className="kit-task-type relative flex h-4 w-[var(--row-col-type)] items-center [&_svg]:size-4">
        {type}
        {pick}
      </span>
      <span role={cellRole} className="kit-task-key min-w-0 truncate whitespace-nowrap [font:var(--t-id)] text-vk-muted-foreground">{keyCell ?? task.key}</span>
      <span role={cellRole} className="kit-task-title flex min-w-0 flex-col justify-center">
        <span className="flex min-w-0 items-center gap-2">
          {name}
          {tags ? <span className="kit-task-tags">{tags}</span> : null}
        </span>
        {note ? <span id={noteId} className="kit-task-note min-w-0 truncate [font:var(--t-caption)] text-faint">{note}</span> : null}
        {said}
      </span>
      <span className="kit-task-cells flex items-center gap-x-2">
        {columns.map((id) => {
          const as = impliedAs(columns, implied, id);
          return <span key={id} role={cellRole} className="kit-cell" data-cell={id} data-region="cell" data-implied={as}>{as ? null : <>{id === "state" ? cellDot : null}{cells?.[id]}</>}</span>;
        })}
        {/* The verbs overlay the row's end — the last cells, at least
            `actionsWidth` — never the title, so it never relayouts, and
            the cells before them stay in reach; a selected row shows none
            (K5-16). */}
        {tail}
        {actions ? <span className="kit-row-actions" style={actionsWidth ? ({ "--row-actions-w": actionsWidth } as CSSProperties) : undefined}>{actions}</span> : null}
      </span>
      {/* The quote hangs under the title on its x, a second grid row (C2.1):
          the first line keeps its 40 and every slot on it. */}
      {quote ? <div className="kit-task-quote">{quote}</div> : null}
    </div>
  );
}

/** A person in a wide cell (assignee, reporter): the 20px avatar and the
 *  FULL name, truncating with an ellipsis (D346: one person face); the
 *  name steps aside where the list narrows to the avatar (under 760). */
export function PersonCell({ avatar, name }: { avatar: ReactNode; name?: ReactNode }) {
  return (
    <span className="kit-person inline-flex min-w-0 items-center gap-2">
      {avatar}
      {name ? <span className="kit-cell-name min-w-0 truncate">{name}</span> : null}
    </span>
  );
}

/** A task label: the bare name ("frontend", never a hash) in the caption
 *  sans, --text-3, no box; a run of them is joined by the faint " · "
 *  (app.css .kit-label). */
export function TaskLabel({ children, title }: { children: ReactNode; title?: string }) {
  return <span className="kit-label" title={title}>{children}</span>;
}
