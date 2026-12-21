// Copied from vitrinka/internal/web/src/kit/collection/kanban.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Kanban (Vitrinka for Teams D11; editorial-ui P20): the ONE lane engine.
// Work › Board is its adopter (VIT-2447, A2.1: the engine the Board grew —
// swimlanes, folded lanes as rails, windowed and paged lanes, rank-aware
// drops, the row motion — moved here whole, so the page keeps only its
// data and its domain). The caller says what each lane holds and what a
// drop means; the kit lays the lanes out, drags, folds and moves them.
//
// Geometry (PM page grammar § 13b, record design D3/A6): every drawn lane
// stands in its place on ONE grid — an open lane on an equal track (never
// narrower than --w-lane-min; a project with no work yet shares the frame),
// a folded lane on a --ctl-h rail, an explicit gap track between each pair
// (--lane-gap between two lanes, --sp-4 beside a rail). The scroller
// bleeds to the frame and pads back by the gutter (app.css `.kit-lanes`).
// With `bands` (swimlanes) the grid is the one vertical scroller and every
// lane rides its rows as a subgrid, so a band starts at the same y in every
// lane; the band names pin under the lane heads while their band scrolls.
//
// Each lane is a `lane` region headed by the category group head
// (SectionHead level="group": the dot in the 20 lead box, the words at +28,
// the count, the caller's + at its end) that is also its fold. A folded
// lane is a rail in its own place, its head set vertically, the whole rail
// the fold's button and a drop target: a drag held over it opens it.
// Without bands a lane's cards are windowed in its own scroller
// (core/virtual-rows) and page as its tail scrolls in; with bands every
// loaded card paints and the lane pages on the grid's scroll.
//
// The drag (K7-20, P233): the ONE drag core's sensors (pointer after 4px,
// touch after a 200ms hold, the keyboard), the row under the pointer first,
// droppables re-measured all the time (a rail opens under the pointer
// mid-drag). The card stays the ONE focusable node: the caller's face takes
// `useKanbanItem`, so Space picks it up and Enter opens it, never a wrapper
// tab stop. A drop reads the lane's painted order (band by band) and hands
// the caller the slot and its neighbours (core/drop-slot), both from the
// band it fell in so they keep the lane's own order; `gesture` holds
// whatever must not reorder under the pointer until the write settles.
//
// Motion (DESIGN.md § Motion): a lane folding fades its body on
// --acc-collapse through --blur-small, THEN its track snaps to the rail and
// the lanes beside it FLIP (core/row-motion `relaid`); unfolding snaps open
// and the first eight cards rise (`riseArrivals`). A card arriving, leaving
// or moving by a read rises, collapses and FLIPs as a list row does; a
// commit that only scrolled a window stays still. A drag's siblings glide
// on `sortableTransition`; a same-lane drop on `dropAnimation`; a card
// crossing lanes glides to its own slot while its siblings FLIP around it
// (`useLandedRows`). Motion off: still.
import {
  DndContext,
  DragOverlay,
  MeasuringStrategy,
  closestCorners,
  useDndContext,
  useDroppable,
  type DragEndEvent,
  type DragStartEvent,
  type SensorDescriptor,
  type SensorOptions,
} from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { Skeleton } from "../atoms/skeleton";
import { cn } from "../core/cn";
import { dragEndOver, dropAnimation, pointerFirst, useDragSensors } from "../core/drag";
import { dropSlot } from "../core/drop-slot";
import { INLINE_EDGE_FADE, useInlineEdges } from "../core/inline-edges";
import { useMotionOff } from "../core/media";
import { motionOff, token, tokenMs } from "../core/motion";
import { dropGhosts, riseArrivals, useRowMotion } from "../core/row-motion";
import { useViewActive } from "../core/view-activity";
import { useVirtualRows, type VirtualRows } from "../core/virtual-rows";
import { useWindowRowMotion } from "../core/window-row-motion";
import { StateDot } from "../domain/state-dot";
import { SectionHead } from "../layout/section";
import { KanbanLaneContext, useKanbanItem, type KanbanId, type KanbanItemData } from "./kanban-item";
import { WindowRetry } from "./window-retry";

export { useKanbanItem, type KanbanId };

/** A lane's own page set: the next page is asked as its tail scrolls in. */
export interface KanbanPaging {
  more: boolean;
  /** A page request in flight. */
  pending: boolean;
  /** The last page request failed: paging stalls until retried. */
  failed?: boolean;
  /** Pages loaded so far. */
  loaded?: number;
  loadMore: () => void;
}

export interface KanbanLane<T> {
  id: string;
  title: string;
  /** The head's lead dot (a state's colour token). */
  dot?: string;
  items: readonly T[];
  /** The head's count words ("12", "12+"); none says nothing. */
  count?: string;
  /** Folded to its rail, in its own place. */
  folded: boolean;
  /** The lane stands as its head alone (a project with no work yet). */
  headOnly?: boolean;
  /** Under the cards: the lane's failed read, or its empty line. */
  tail?: ReactNode;
  /** The head's end (the lane's +). */
  action?: ReactNode;
  /** What opens under the head (an inline create). */
  add?: ReactNode;
  paging?: KanbanPaging;
  /** A swimlane band's count words in this lane. */
  bandCount?: (band: string, items: readonly T[]) => string;
  /** The lane's own stamps (data-status, data-e2e). */
  attrs?: Record<`data-${string}`, string | undefined>;
}

/** A swimlane: one band across every lane. */
export interface KanbanBand<T> {
  value: string;
  title: ReactNode;
  match: (item: T) => boolean;
  /** Under the band's cards in one lane (that lane's + for this band). */
  foot?: (lane: string) => ReactNode;
}

/** A drop: `item` from lane `from` into lane `to` at `index` (the slot in
 *  the lane's own item order, without the card itself), between neighbours
 *  that keep that order (with swimlanes: from the band it fell in). */
export interface KanbanMove<T> {
  item: T;
  from: string;
  to: string;
  index: number;
  /** The neighbour that will sit above the card. */
  before?: KanbanId;
  /** The neighbour that will sit below it. */
  after?: KanbanId;
}

export interface KanbanProps<T> {
  lanes: readonly KanbanLane<T>[];
  /** Stable (module-level or memoised): every lane re-renders on a change. */
  itemId: (item: T) => KanbanId;
  /** Names an item for screen-reader drag announcements. */
  itemLabel: (item: T) => string;
  /** Paints one card (its face takes `useKanbanItem`). Stable. */
  renderCard: (item: T, lane: string) => ReactNode;
  /** The card riding the overlay, `width` wide: a face with no sortable
   *  binding (one sortable per id). */
  renderGhost: (item: T, width: number) => ReactNode;
  /** Swimlanes, in order. */
  bands?: readonly KanbanBand<T>[] | null;
  /** The person folded or opened a lane (its head, its rail, a drag held
   *  over a rail). Stable. */
  onFold?: (lane: string, folded: boolean) => void;
  /** The person dropped a card: return the write, the gesture holds until
   *  it settles. A drop that means nothing returns undefined. */
  onMove?: (move: KanbanMove<T>) => PromiseLike<unknown> | undefined;
  /** Held from a drag's start to its write's end (live frames wait). Stable. */
  gesture?: { begin: () => void; end: (write?: PromiseLike<unknown>) => void };
  /** The keyboard's item: a windowed lane scrolls it in; a swimlane card
   *  takes focus and scrolls clear of the pinned heads. */
  focusId?: KanbanId | null;
  /** Focus is taken only from inside this ancestor (a selector), never from
   *  a field or anything outside it. Default: the lanes themselves. */
  focusWithin?: string;
  /** A lane the caller just opened by its own door: it scrolls fully into
   *  the plane (a new object each time). */
  reveal?: { lane: string } | null;
  /** Loaded or unfolded cards show immediately; drag feedback stays. */
  stillCards?: boolean;
  /** The lanes share the frame instead of keeping a card's width (a
   *  project with no work yet); `children` then stand under the heads. */
  fresh?: boolean;
  /** A card's height before it is measured. */
  estimate?: number;
  /** The lanes' scroller (the grid element). */
  scrollerRef?: (el: HTMLDivElement | null) => void;
  /** Capture a programmatic move before the caller applies its placement. */
  transferRef?: RefObject<((id: KanbanId, from: string, to: string) => (failed?: boolean) => void) | null>;
  className?: string;
  /** Spans the grid under the lane heads (the fresh board's empty state). */
  children?: ReactNode;
  [data: `data-${string}`]: string | undefined;
}

interface LaneDrop { type: "lane"; lane: string }

/** The droppable under the pointer at a drop: a card or a lane, or none. */
export type KanbanOver = { id: KanbanId; data?: KanbanItemData | LaneDrop } | null | undefined;

/** What a drop means (the drop's pure half, exported for its tests): the
 *  move of `moving` out of lane `from` into the lane under the pointer, or
 *  null when the pointer fell on no lane. A lane's id may be "" (the Board's
 *  Unassigned, No sprint, No priority and Unestimated lanes): only drag data
 *  that is absent cancels, never an empty id. */
export function kanbanDrop<T>(lanes: readonly KanbanLane<T>[], bands: readonly KanbanBand<T>[] | null, itemId: (item: T) => KanbanId, drag: { item: T; from: string }, moving: KanbanId, over: KanbanOver): KanbanMove<T> | null {
  const data = over?.data;
  if (!over || data?.lane === undefined) return null;
  const to = data.lane;
  // The slot is WITHOUT the dragged card, so the lane-itself drop (the empty
  // space under the last card) counts the neighbours, never the raw list. A
  // card the lane does not hold lands at its end.
  const items = lanes.find((l) => l.id === to)?.items ?? [];
  const order = items.map(itemId);
  const overId = data.type === "item" ? over.id : undefined;
  const overItem = overId === undefined ? undefined : items.find((it) => itemId(it) === overId);
  const band = bands && overItem !== undefined ? bands.find((b) => b.match(overItem)) : undefined;
  let { before, after } = dropSlot(order, moving, overId) ?? dropSlot(order, moving);
  if (bands && band) {
    // Swimlanes paint a lane band by band, so the slot is read in that
    // painted order (the way the drag previewed it), but its neighbours come
    // from the band the card fell in alone: both then sit in the lane's own
    // order (a band keeps it), never across a band edge — ranks A1 B2 A3 B4
    // paint A1 A3 | B2 B4, and a drop between A3 and B2 must never name
    // before A3, after B2 (the rank door refuses the inverted pair).
    const painted = bands.flatMap((b) => items.filter(b.match)).map(itemId);
    const own = new Set(items.filter(band.match).map(itemId));
    const slot = dropSlot(painted, moving, overId) ?? dropSlot(painted, moving);
    before = slot.before !== undefined && own.has(slot.before) ? slot.before : undefined;
    after = slot.after !== undefined && own.has(slot.after) ? slot.after : undefined;
  }
  // `index` is the slot in the lane's own order, beside the neighbours.
  const rest = order.filter((id) => id !== moving);
  const at = order.indexOf(moving);
  const index = after !== undefined ? rest.indexOf(after) : before !== undefined ? rest.indexOf(before) + 1 : at >= 0 ? at : rest.length;
  return { item: drag.item, from: drag.from, to, index, before, after };
}

const collision = pointerFirst(closestCorners);
// A Kanban that writes no move (no onMove: a role whose grant refuses it)
// lifts nothing, so no card is carried toward a drop that cannot land.
const NO_SENSORS: SensorDescriptor<SensorOptions>[] = [];
const noop = () => undefined;

/** A plane relaid under the held card (a rail opening, a lane drawn back)
 *  moves every lane after it, and their cards. dnd-kit measures droppables
 *  when a drag starts or one comes or goes, and a lane that resizes
 *  re-measures itself alone: the lanes beside it kept their old rects, a
 *  stale rail rect over the opened lane won the pointer, and the empty lane
 *  under the card never read as over (e2e: one drag in forty). So every
 *  droppable is measured again: at once for the lanes (the measure reads
 *  through their own FLIP), and once the lanes' FLIP has landed for the
 *  cards inside them. */
function MeasureOnRelay({ grid, relaid, held }: { grid: RefObject<HTMLDivElement | null>; relaid: string; held: boolean }) {
  const dnd = useDndContext();
  const latest = useRef(dnd);
  latest.current = dnd;
  const holding = useRef(held);
  holding.current = held;
  useEffect(() => {
    if (!holding.current) return;
    const measureAll = () => latest.current.measureDroppableContainers([...latest.current.droppableContainers.keys()]);
    measureAll();
    const moving = [...(grid.current?.children ?? [])].flatMap((el) => (typeof el.getAnimations === "function" ? el.getAnimations() : []));
    if (!moving.length) return;
    let live = true;
    void Promise.allSettled(moving.map((a) => a.finished)).then(() => {
      if (live && holding.current) measureAll();
    });
    return () => {
      live = false;
    };
    // only a relaid plane re-measures; the grid ref and `latest` are stable
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [relaid]);
  return null;
}

type Flight = { id: KanbanId; to: string; face: HTMLElement; start: DOMRect };

function cardIn(grid: HTMLElement | null, lane: string, id: KanbanId): HTMLElement | null {
  const rail = grid?.querySelector(`[data-kanban-lane="${CSS.escape(lane)}"]:not([data-row-ghost])`);
  return rail?.querySelector<HTMLElement>(`[data-kanban-item="${CSS.escape(String(id))}"]:not([data-row-ghost] *)`) ?? null;
}

function captureFlight(id: KanbanId, to: string, face: HTMLElement | null): Flight | null {
  if (!face || motionOff()) return null;
  const start = face.getBoundingClientRect();
  if (!start.width || !start.height || start.right <= 0 || start.bottom <= 0 || start.left >= window.innerWidth || start.top >= window.innerHeight) return null;
  const copy = face.cloneNode(true) as HTMLElement;
  copy.removeAttribute("data-kanban-item");
  copy.removeAttribute("data-task-id");
  copy.removeAttribute("data-ghost");
  return { id, to, start, face: copy };
}

/** Carry the released face over the independently clipped lane lists until
 * the one real destination card is ready to take over (vitr:dec/wjb9cn4). */
function playFlight(host: HTMLElement, target: HTMLElement, { face, start }: Flight): (() => void) | undefined {
  if (motionOff() || typeof face.animate !== "function") return;
  const end = target.getBoundingClientRect();
  const board = host.getBoundingClientRect();
  const clip = target.closest(".kit-lane-list")?.getBoundingClientRect() ?? board;
  if (!end.width || !end.height || end.right <= Math.max(0, clip.left, board.left) || end.left >= Math.min(window.innerWidth, clip.right, board.right) ||
    end.bottom <= Math.max(0, clip.top, board.top) || end.top >= Math.min(window.innerHeight, clip.bottom, board.bottom)) return;
  // A rail may still be gliding open. Its FLIP is translation-only: aim
  // at the settled slot rather than its position in this particular frame.
  let x = end.x - start.x, y = end.y - start.y;
  for (let el: HTMLElement | null = target; el && el !== host; el = el.parentElement) {
    const transform = getComputedStyle(el).transform;
    if (transform === "none") continue;
    const matrix = new DOMMatrixReadOnly(transform);
    x -= matrix.m41;
    y -= matrix.m42;
  }
  if (!x && !y && start.width === end.width && start.height === end.height) return;
  face.inert = true;
  face.setAttribute("aria-hidden", "true");
  Object.assign(face.style, {
    position: "fixed", top: `${start.y}px`, left: `${start.x}px`, width: `${start.width}px`, height: `${start.height}px`,
    margin: "0", pointerEvents: "none", transformOrigin: "top left", transform: "none", transition: "none", zIndex: "var(--z-drag, 100)",
  });
  host.after(face);
  const opacity = target.style.opacity;
  // dnd-kit may restore keyboard focus after the destination mounts. Keep
  // the real card focusable even before that happens; only its face travels.
  target.style.opacity = "0";
  const animation = face.animate([
    { transform: "none" },
    { transform: `translate(${x}px, ${y}px) scale(${end.width / start.width}, ${end.height / start.height})` },
  ], { duration: tokenMs("--row-move-dur"), easing: token("--ease-smooth-out"), fill: "both" });
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    target.style.opacity = opacity;
    face.remove();
    animation.cancel();
  };
  void animation.finished.then(finish, finish);
  return finish;
}

/** What a drop did: whether `onMove` started a write, the lane it left, and
 *  the lane it fell on (none: undefined), as the drop read it (core/drag dragEndOver). */
export interface KanbanEnded { moved: boolean; from: string; to: string | undefined }

/** The screen reader's words for a drag (dnd-kit `announcements`). The
 *  end's are said after the drop handler ran (`ended`, read once): a drop
 *  that wrote nothing says the card stays where it was, never that it
 *  moved, and the lane named is the one the drop read, never dnd-kit's
 *  `over` behind it. By the card's id; a lane's id may be "" (Unassigned):
 *  only an absent lane is none. */
export function kanbanAnnouncements<T>(lanes: readonly KanbanLane<T>[], itemId: (item: T) => KanbanId, itemLabel: (item: T) => string, ended: { current: KanbanEnded | null }) {
  const titleOf = (lane: string) => lanes.find((l) => l.id === lane)?.title ?? lane;
  const label = (id: KanbanId) => {
    for (const l of lanes) {
      const it = l.items.find((i) => itemId(i) === id);
      if (it !== undefined) return itemLabel(it);
    }
    return "card";
  };
  type Moment = { active: { id: KanbanId }; over: { data: { current?: Record<string, unknown> } } | null };
  return {
    onDragStart: ({ active }: { active: { id: KanbanId } }) => `Picked up ${label(active.id)}. Use arrow keys to move, space to drop, escape to cancel.`,
    onDragOver: ({ over }: Moment) => {
      const lane = over?.data.current?.lane as string | undefined;
      return lane !== undefined ? `Over ${titleOf(lane)}.` : "Not over a lane.";
    },
    onDragEnd: ({ active, over }: Moment) => {
      const end = ended.current;
      ended.current = null;
      const lane = end ? end.to : (over?.data.current?.lane as string | undefined);
      if (lane === undefined) return "Drop cancelled.";
      if (end && !end.moved) return `${label(active.id)} stays in ${titleOf(end.from)}.`;
      return `Moved ${label(active.id)} to ${titleOf(lane)}.`;
    },
    onDragCancel: () => "Move cancelled.",
  };
}

export function Kanban<T>({ lanes, itemId, itemLabel, renderCard, renderGhost, bands = null, onFold, onMove, gesture, focusId = null, focusWithin, reveal = null, stillCards = false, fresh = false, estimate = 76, scrollerRef, transferRef, className, children, ...data }: KanbanProps<T>) {
  const still = useMotionOff(); // dnd-kit animates its overlay itself, past the stylesheet
  const sensors = useDragSensors();
  const [active, setActive] = useState<{ item: T; width: number } | null>(null);
  const held = useRef<{ item: T; from: string } | null>(null);
  // What the last drop did, for its end's words (kanbanAnnouncements).
  const ended = useRef<KanbanEnded | null>(null);
  // A card dropped into ANOTHER lane, gone from the lane it left until its
  // write settles (see the drop below).
  const [leaving, setLeaving] = useState<{ id: KanbanId; lane: string; move: number } | null>(null);
  // Each drop into another lane mounts the overlay afresh (its key), so the
  // card it carried is gone in the drop's own commit (see the overlay below).
  const [landings, setLandings] = useState(0);
  const grid = useRef<HTMLDivElement | null>(null);
  const overlay = useRef<HTMLDivElement | null>(null);
  const flight = useRef<Flight | null>(null);
  const finishFlight = useRef<(() => void) | undefined>(undefined);
  const flying = useRef<Pick<Flight, "id" | "face"> | null>(null);
  const [transferring, setTransferring] = useState<KanbanId | null>(null);
  // (GenesisTools) Writes overlap: each move cleans up only its own flight and its own "left the lane" state.
  const moves = useRef(0);
  const transfers = useRef(0);
  const transfer = useCallback((id: KanbanId, from: string, to: string) => {
    const live = flying.current;
    const source = live?.id === id && live.face.isConnected ? live.face : cardIn(grid.current, from, id);
    const pending = captureFlight(id, to, source);
    finishFlight.current?.();
    flight.current = pending;
    setTransferring(id);
    const own = ++transfers.current;
    return (failed?: boolean) => {
      if (flight.current === pending) flight.current = null;
      if (failed && pending && flying.current?.face === pending.face) finishFlight.current?.();
      if (transfers.current === own) setTransferring(null);
    };
  }, []);
  useLayoutEffect(() => {
    if (!transferRef) return;
    transferRef.current = transfer;
    return () => { transferRef.current = null; };
  }, [transferRef, transfer]);
  useLayoutEffect(() => () => finishFlight.current?.(), []);
  useLayoutEffect(() => { if (still) finishFlight.current?.(); }, [still]);
  const shown = useMemo(
    () => (leaving ? lanes.map((l) => (l.id === leaving.lane ? { ...l, items: l.items.filter((it) => itemId(it) !== leaving.id) } : l)) : lanes),
    [lanes, leaving, itemId],
  );

  const itemOf = useCallback(
    (lane: string, id: KanbanId): T | undefined => lanes.find((l) => l.id === lane)?.items.find((it) => itemId(it) === id),
    [lanes, itemId],
  );
  const onDragStart = useCallback(
    (e: DragStartEvent) => {
      const from = (e.active.data.current as KanbanItemData | undefined)?.lane ?? "";
      const item = itemOf(from, e.active.id);
      if (item === undefined) return;
      finishFlight.current?.();
      flight.current = null;
      gesture?.begin();
      held.current = { item, from };
      // dnd-kit has often not measured the card yet when the drag starts (initial is null), so the card in its lane
      // gives the width; a fixed 260 made the lifted card wider than its lane (W1-23).
      setActive({ item, width: e.active.rect.current.initial?.width ?? cardIn(grid.current, from, e.active.id)?.getBoundingClientRect().width ?? 260 });
    },
    [itemOf, gesture],
  );
  const onDragEnd = useCallback(
    (e: DragEndEvent) => {
      const drag = held.current;
      held.current = null;
      setActive(null);
      // Where the drag ends (a keyboard drop: where its last arrow put the
      // card, never dnd-kit's `over` still a task behind; core/drag).
      const end = dragEndOver(e);
      const over = end ? { id: end.id, data: end.data.current as KanbanItemData | LaneDrop | undefined } : null;
      const move = drag && onMove ? kanbanDrop(lanes, bands, itemId, drag, e.active.id, over) : null;
      if (!drag || !move || !onMove) {
        ended.current = drag ? { moved: false, from: drag.from, to: over?.data?.lane } : null;
        gesture?.end();
        return;
      }
      // The write rides the gesture's end and holds live frames until it
      // settles.
      const crossed = move.to !== drag.from;
      const released = crossed ? captureFlight(itemId(drag.item), move.to, overlay.current?.firstElementChild as HTMLElement | null) : null;
      const write = onMove(move);
      // The end's words say what the drop did: a drop that wrote nothing
      // (a lane the card may not enter) leaves it where it was.
      ended.current = { moved: !!write, from: drag.from, to: move.to };
      // Into another lane: the card leaves its lane in this commit (with
      // `active` gone, so the overlay plays no glide back to it), stands in
      // its new one in the same commit when the adopter's optimistic step
      // writes inside `onMove` (the Board's move and patch: motion check 3,
      // VIT-2454), and comes back only if the write is refused. Left to a
      // later tick, the card would stand in the lane it left while the glide
      // measured it there and flew a copy back to it (the double card).
      if (write && crossed) {
        const id = itemId(drag.item);
        flight.current = released;
        const move = ++moves.current;
        setLeaving({ id, lane: drag.from, move });
        setLandings((n) => n + 1);
        const settled = () => setLeaving((l) => (l?.move === move ? null : l));
        void write.then(settled, () => {
          if (flight.current === released) flight.current = null;
          if (released && flying.current?.face === released.face) finishFlight.current?.();
          settled();
        });
      }
      gesture?.end(write);
    },
    [lanes, bands, onMove, gesture, itemId],
  );
  const onDragCancel = useCallback(() => {
    held.current = null;
    setActive(null);
    gesture?.end();
  }, [gesture]);

  const announcements = useMemo(() => kanbanAnnouncements(lanes, itemId, itemLabel, ended), [lanes, itemId, itemLabel]);

  // A lane just opened from its rail scrolls fully into the plane; a lane
  // the plane edge cuts fades there, so the sideways scroll is said, never
  // a title sliced mid-word without a cue. Its layout effect runs BEFORE
  // the row motion's below: it measures the lane where it now stands,
  // never at the FLIP's starting offset, which scrolled the plane by that
  // offset and slid the next rails under a card held still over this one
  // (each opened in turn and the drop landed in Done).
  const [revealed, setRevealed] = useState<{ lane: string } | null>(null);
  useEffect(() => {
    if (reveal) setRevealed(reveal);
  }, [reveal]);
  const edges = useInlineEdges(revealed ? `[data-kanban-lane="${CSS.escape(revealed.lane)}"]` : "[data-none]", revealed);
  const fold = useCallback(
    (lane: string, folded: boolean) => {
      onFold?.(lane, folded);
      if (!folded) setRevealed({ lane });
    },
    [onFold],
  );

  // A lane folding to its rail, or opening from it, snaps its track and the
  // lanes beside it FLIP to their new places (record design A7); a lane
  // drawn or gone arrives and leaves as a row. First paint is still.
  const folds = useMemo(() => shown.map((l) => l.folded), [shown]);
  const relaid = shown.map((l) => `${l.id}:${l.folded ? 1 : 0}`).join(" ");
  useRowMotion(grid, { rows: isLaneRow, relaid });
  // The lane a dropped card left closes its gap, but the card's remove ghost
  // (its dimmed drag source, fading where it stood) would be a second copy
  // beside the card already standing in its new lane: a dragged row never
  // moves (DESIGN.md § Motion rule 5). This parent's layout effect runs after
  // the lanes' row motion in the drop's commit, so the ghost never paints.
  useLayoutEffect(() => {
    if (leaving) dropGhosts(`[data-kanban-item="${CSS.escape(String(leaving.id))}"]`, grid.current ?? undefined);
  }, [leaving]);
  useLayoutEffect(() => {
    const pending = flight.current;
    const host = grid.current;
    if (!host) return;
    if (transferring !== null) dropGhosts(`[data-kanban-item="${CSS.escape(String(transferring))}"]`, host);
    if (!pending) return;
    const target = cardIn(host, pending.to, pending.id);
    if (!target) {
      // Wait for a programmatic write's next commit; a drop into a rail or
      // outside the mounted window has no card to hand off to.
      if (leaving) flight.current = null;
      return;
    }
    flight.current = null;
    dropGhosts(`[data-kanban-item="${CSS.escape(String(pending.id))}"]`, host);
    finishFlight.current?.();
    finishFlight.current = playFlight(host, target, pending);
    flying.current = finishFlight.current ? pending : null;
  });
  const edgesRef = edges.ref;
  const gridNode = useCallback(
    (node: HTMLDivElement | null) => {
      grid.current = node;
      edgesRef(node);
      scrollerRef?.(node);
    },
    [edgesRef, scrollerRef],
  );

  return (
    <DndContext
      sensors={onMove ? sensors : NO_SENSORS}
      collisionDetection={collision}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragCancel={onDragCancel}
      accessibility={{ announcements }}
      // Measured before and during a drag; a plane relaid under the held
      // card re-measures every droppable (MeasureOnRelay), since dnd-kit
      // itself re-measures only a droppable that resized.
      measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
    >
      <MeasureOnRelay grid={grid} relaid={relaid} held={active !== null} />
      <div ref={gridNode} className={cn("kit-lanes", bands && "is-swim", INLINE_EDGE_FADE, className)} style={bands ? swimGrid(folds, fresh, bands.length) : lanesOf(folds, fresh)} data-edge={edges.edge || undefined} {...data}>
        {shown.map((lane, i) => (
          <Lane key={lane.id} lane={lane} column={laneColumn(i)} bands={bands} itemId={itemId} renderCard={renderCard} onFold={fold} focusId={focusId} focusWithin={focusWithin} estimate={estimate} stillCards={stillCards} landing={leaving?.id ?? transferring} />
        ))}
        {children ? <div className="col-span-full pt-8">{children}</div> : null}
      </div>
      {/* A cross-lane drop uses its own flight to the mounted destination.
          dnd-kit keeps a clone of the overlay's card past the drop even with
          no glide, and lets it go on a later update: inside a pointer's own
          release that update is flushed before the paint, from anywhere else
          (a script's release, a frame callback) it is a task of its own and
          the frame between draws the card twice, the clone at the pointer
          and the card in its lane (VIT-2831). A new key unmounts the old
          overlay, clone and all, in the drop's commit. */}
      <DragOverlay key={landings} dropAnimation={leaving ? null : dropAnimation(still)}>
        {active ? <div ref={overlay}>{renderGhost(active.item, active.width)}</div> : null}
      </DragOverlay>
    </DndContext>
  );
}

/** The open lanes' tracks (equal, never narrower than a card's title,
 *  --w-lane-min; past it the plane scrolls sideways). `fresh`: a project
 *  with no work yet has no title to keep whole, so its lanes share the
 *  frame. Also a composed empty state's `pointTracks` under the lanes. */
export const kanbanTracks = (n: number, fresh: boolean): string => `repeat(${Math.max(1, n)}, ${fresh ? "minmax(0, 1fr)" : "minmax(var(--w-lane-min), 1fr)"})`;

/** The grid's columns, lane by lane in order (record design D3, A6): an
 *  open lane's track, a folded lane's rail --ctl-h wide IN ITS PLACE, and
 *  an explicit gap track between each pair — --lane-gap between two open
 *  lanes, --sp-4 beside a rail — so four open lanes and two rails are 1120
 *  wide and fit the 1440 frame unscrolled. */
function laneTracks(folds: readonly boolean[], fresh: boolean): string {
  const open = fresh ? "minmax(0, 1fr)" : "minmax(var(--w-lane-min), 1fr)";
  if (!folds.length) return open;
  return folds.map((f, i) => `${i ? (f || folds[i - 1] ? "var(--sp-4) " : "var(--lane-gap) ") : ""}${f ? "var(--ctl-h)" : open}`).join(" ");
}
/** The i-th lane's column: every other track, past the gap tracks. */
const laneColumn = (i: number): number => 2 * i + 1;
/** One row the plane's height: each lane keeps its own scroller. A fresh
 *  plane: the heads' row, then what spans them. */
const lanesOf = (folds: readonly boolean[], fresh = false): CSSProperties => ({ gridTemplateColumns: laneTracks(folds, fresh), gridTemplateRows: fresh ? "auto minmax(0, 1fr)" : "minmax(0, 1fr)" });
/** Swimlanes: a row for the lane heads, one per band, one for the tails. */
const swimGrid = (folds: readonly boolean[], fresh: boolean, bands: number): CSSProperties => ({ gridTemplateColumns: laneTracks(folds, fresh), gridTemplateRows: `auto ${"auto ".repeat(bands)}1fr` });

/** A windowed lane's card rows (the spacers and the retry are not rows). */
const isCardRow = (el: Element) => el.hasAttribute("data-index");
/** The plane's own rows are its lanes (never what spans them). */
const isLaneRow = (el: Element) => el.classList.contains("kit-lane");
const isSwimCell = (el: Element) => el.classList.contains("kit-swim-cell");

const QUIET_PAGES = 3;
/** (GenesisTools) A swimlane lane paints every card it holds, so it stops asking by itself at this many more. */
const SWIM_AUTO_CARDS = 200;

/** A swimlane lane paints every loaded card — bands line up across lanes on
 *  real heights only, never on a window's spacers — so it pages without the
 *  window, by core/virtual-rows' rules: the next page is asked as the lane's
 *  tail comes within a screen of the plane's viewport, once per page and
 *  never after a failed one, and a set that keeps arriving without a new
 *  card stops after three pages for the reader to continue. */
function useSwimPaging(count: number, paging: KanbanPaging | undefined, on: boolean): Pick<VirtualRows, "stalled" | "drained" | "retry"> & { capped: boolean; tailRef: RefObject<HTMLDivElement | null> } {
  const tailRef = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = tailRef.current;
    if (!on || !el) return;
    const io = new IntersectionObserver((entries) => setNear(entries.some((e) => e.isIntersecting)), { root: el.closest<HTMLElement>(".kit-lanes"), rootMargin: "100% 0px" });
    io.observe(el);
    return () => {
      io.disconnect();
      setNear(false);
    };
  }, [on]);
  const loaded = paging?.loaded ?? 0;
  const asked = useRef("");
  const quiet = useRef({ count, pages: 0 });
  const [drained, setDrained] = useState(false);
  const [limit, setLimit] = useState(SWIM_AUTO_CARDS);
  const capped = count >= limit;
  useEffect(() => {
    if (quiet.current.count === count) return;
    quiet.current = { count, pages: 0 };
    setDrained(false);
  }, [count]);
  const more = !!paging?.more;
  const pending = !!paging?.pending;
  const failed = !!paging?.failed;
  const loadMore = paging?.loadMore ?? noop;
  useEffect(() => {
    if (!on || !near || !more || pending || failed || drained || capped) return;
    const key = `${count}:${loaded}`;
    if (asked.current === key) return;
    if (quiet.current.count === count && quiet.current.pages >= QUIET_PAGES) {
      setDrained(true);
      return;
    }
    asked.current = key;
    quiet.current = { count, pages: quiet.current.count === count ? quiet.current.pages + 1 : 1 };
    loadMore();
  }, [on, near, count, loaded, more, pending, failed, drained, capped, loadMore]);
  const retry = useCallback(() => {
    asked.current = "";
    quiet.current = { count: -1, pages: 0 };
    setDrained(false);
    setLimit(count + SWIM_AUTO_CARDS);
    loadMore();
  }, [count, loadMore]);
  return { tailRef, stalled: (failed || drained || capped) && more && !pending, drained, capped: capped && !failed, retry };
}

interface LaneProps<T> {
  lane: KanbanLane<T>;
  /** The lane's grid column (laneColumn). */
  column: number;
  bands: readonly KanbanBand<T>[] | null;
  itemId: (item: T) => KanbanId;
  renderCard: (item: T, lane: string) => ReactNode;
  onFold: (lane: string, folded: boolean) => void;
  focusId: KanbanId | null;
  focusWithin?: string;
  estimate: number;
  /** The card a drop into another lane placed, while its write is in
   *  flight (Kanban's `leaving`): the lane holding it lets it stand. */
  landing: KanbanId | null;
  stillCards: boolean;
}

/** One lane, memoised around stable props: a drag frame, a focus move or a
 *  neighbour's read re-renders only what changed. */
function LaneBody<T>({ lane, column, bands: swimlanes, itemId, renderCard, onFold, focusId, focusWithin, estimate, landing, stillCards }: LaneProps<T>) {
  const key = lane.id;
  const folded = lane.folded;
  const { setNodeRef, isOver } = useDroppable({ id: `lane:${key}`, data: { type: "lane", lane: key } satisfies LaneDrop });
  // Swimlanes: the lane's cards band by band, each band one row of the
  // grid (swimGrid); the sortable order follows the painted one.
  const bands = useMemo(() => swimlanes?.map((sw) => ({ value: sw.value, title: sw.title, foot: sw.foot, items: lane.items.filter(sw.match) })) ?? null, [lane.items, swimlanes]);
  const ids = useMemo(() => (bands ? bands.flatMap((b) => b.items) : lane.items).map(itemId), [bands, lane.items, itemId]);
  const listRef = useRef<HTMLDivElement>(null);
  // A drag held over a rail opens that lane, so the drop lands where the
  // person can see it.
  useEffect(() => {
    if (folded && isOver) onFold(key, false);
  }, [folded, isOver, onFold, key]);
  // Without bands the lane's cards are windowed inside its own scroller;
  // the next page arrives as the last cards scroll into view. A swimlane
  // lane pages and focuses on the plane's scroll instead (useSwimPaging).
  const windowed = !folded && !bands;
  const focusIndex = useMemo(() => (bands || focusId === null ? -1 : lane.items.findIndex((it) => itemId(it) === focusId)), [bands, lane.items, focusId, itemId]);
  const virtual = useVirtualRows({
    count: windowed ? lane.items.length : 0,
    estimate,
    scrollRef: listRef,
    // A folded lane paints nothing, so it must not page either: an empty
    // window would otherwise drain every remaining page unasked.
    hasNextPage: windowed && !!lane.paging?.more,
    isFetchingNextPage: !!lane.paging?.pending,
    nextPageError: lane.paging?.failed,
    loaded: lane.paging?.loaded,
    fetchNextPage: lane.paging?.loadMore,
    focusIndex,
  });
  const swim = !folded && !!bands;
  // (GenesisTools) A head-only lane draws no tail; its paging starts when the tail mounts.
  const swimPages = useSwimPaging(lane.items.length, lane.paging, swim && !lane.headOnly);
  // A card arriving, leaving or moving by a read, a filter or another
  // person's move rises, collapses and FLIPs on the --row-* clock as the
  // List's rows do. A drag's own motion (dnd-kit's transform) holds it; a
  // commit that only scrolled the window (the same items) re-measures and
  // stays still (rule 5). A card a drop placed here stands (useLandedRows).
  const cards = useRef<HTMLDivElement | null>(null);
  const { containerRef } = virtual;
  const landed = landing !== null && lane.items.some((it) => itemId(it) === landing) ? landing : null;
  const box = useWindowRowMotion(containerRef, lane.items, folded, false, { ...useLandedRows(landed), enter: !stillCards });
  const cardsBox = useCallback((el: HTMLDivElement | null) => { cards.current = el; box(el); }, [box]);
  // j/k onto a swimlane card hands it focus and scrolls it clear of the
  // pinned heads (its scroll-margin) — never taken from a field or from
  // outside `focusWithin`.
  const section = useRef<HTMLElement | null>(null);
  const sectionRef = useCallback((el: HTMLElement | null) => {
    section.current = el;
    setNodeRef(el);
  }, [setNodeRef]);
  const viewActive = useViewActive();
  useEffect(() => {
    if (!swim || !viewActive || focusId === null) return;
    const card = section.current?.querySelector<HTMLElement>(`[data-kanban-item="${CSS.escape(String(focusId))}"]`);
    const focused = document.activeElement;
    if (!card || card === focused) return;
    const scope = focusWithin ? card.closest(focusWithin) : card.closest(".kit-lanes");
    if (focused && focused !== document.body && (!scope?.contains(focused) || focused.matches("input, textarea, select, [contenteditable]"))) return;
    card.scrollIntoView({ block: "nearest" });
    card.focus({ preventScroll: true });
  }, [swim, viewActive, focusId, focusWithin]);
  // The fold (record design A7): folding fades the lane's body on
  // --acc-collapse through --blur-small, THEN the track snaps to its rail;
  // unfolding snaps the track open; unless stillCards, the first eight rise.
  // Motion off: the fold is immediate.
  const folding = useRef(false);
  const toggle = useCallback(() => {
    if (folded) { onFold(key, false); return; }
    if (folding.current) return;
    const body = [...(section.current?.children ?? [])].filter((c) => c.tagName !== "HEADER");
    if (motionOff() || !body.length) { onFold(key, true); return; }
    folding.current = true;
    // one filter list at both ends: a blur to or from `none` is the shape that crashed WebKit (VIT-3122)
    const frames: Keyframe[] = [{ opacity: 1, filter: "blur(0px)" }, { opacity: 0, filter: `blur(${token("--blur-small")})` }];
    const runs = body.flatMap((el) => (typeof (el as HTMLElement).animate === "function" ? [(el as HTMLElement).animate(frames, { duration: tokenMs("--acc-collapse"), easing: token("--acc-ease"), fill: "forwards" })] : []));
    const done = () => { folding.current = false; onFold(key, true); };
    if (!runs.length) { done(); return; }
    void runs[0]!.finished.then(done, done);
  }, [folded, key, onFold]);
  const wasFolded = useRef(folded);
  const arrivals = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    const opened = wasFolded.current && !folded;
    wasFolded.current = folded;
    if (!opened || stillCards) return;
    return (arrivals.current = bands ? riseArrivals(section.current, isSwimCell) : riseArrivals(cards.current, isCardRow));
    // only the fold's own change rises the cards
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folded, stillCards]);
  // An empty rail a held card opened waits for its first rows to rise them;
  // the card dropped into it is the dragged row, never that arrival (rule
  // 5), so the wait ends before the drop's commit is observed.
  useLayoutEffect(() => {
    if (landed !== null) arrivals.current();
  }, [landed]);
  const fold = { open: !folded, onToggle: toggle, toggleLabel: `${folded ? "Expand" : "Collapse"} ${lane.title}` };
  const lead = lane.dot ? <StateDot colour={lane.dot} /> : undefined;
  const own = { ref: sectionRef, style: { gridColumn: column }, "data-region": "lane", "data-kanban-lane": key, "aria-label": `${lane.title} lane`, ...lane.attrs };
  if (folded) {
    // The same head set vertically on its rail: the chevron, the dot, the
    // name and the count read top down; the fold's hit area is the rail.
    return (
      <section {...own} className={cn("kit-lane is-rail", isOver && "is-over")} data-folded="">
        <header className="kit-rail-head">
          <SectionHead level="group" as="h2" lead={lead} title={lane.title} count={lane.count} {...fold} />
        </header>
      </section>
    );
  }
  // An open lane's head: sticky on the ground over its scrolling cards; on
  // a swimlane plane the 40px ground the band names pin under.
  const head = (
    <header className={cn("kit-lane-head", bands && "z-[2] pt-4")}>
      <SectionHead level="group" as="h2" lead={lead} title={lane.title} count={lane.count} {...fold} action={lane.action} />
      {lane.add}
    </header>
  );
  if (lane.headOnly) {
    return (
      <section {...own} className={cn("kit-lane", isOver && "is-over")}>
        {head}
      </section>
    );
  }
  if (bands) {
    // The lane is a subgrid of the plane: its head, one cell per band (the
    // band's name pinned under the head while the band scrolls), its tail.
    return (
      <section {...own} className={cn("kit-lane", isOver && "is-over")}>
        {head}
        <KanbanLaneContext.Provider value={key}>
          <SortableContext id={key} items={ids} strategy={verticalListSortingStrategy}>
            {bands.map((band) => (
              <div key={band.value} className="kit-swim-cell" data-swimlane={band.value}>
                <div className="kit-swim-head mb-1 pt-4">
                  <SectionHead level="group" as="h3" title={band.title} count={lane.bandCount ? lane.bandCount(band.value, band.items) : String(band.items.length)} />
                </div>
                <SwimCards stillCards={stillCards} landed={landed !== null && band.items.some((it) => itemId(it) === landed) ? landed : null}>
                  {band.items.map((it) => <Fragment key={itemId(it)}>{renderCard(it, key)}</Fragment>)}
                </SwimCards>
                {band.foot ? <div className="kit-swim-foot mt-1 flex justify-start opacity-60 transition-opacity hover:opacity-100 focus-within:opacity-100">{band.foot(key)}</div> : null}
              </div>
            ))}
          </SortableContext>
        </KanbanLaneContext.Provider>
        <div ref={swimPages.tailRef}>
          <WindowRetry virtual={swimPages} what="cards" />
          {lane.tail}
        </div>
      </section>
    );
  }
  return (
    <section {...own} className={cn("kit-lane", isOver && "is-over")}>
      {head}
      <div ref={listRef} className="kit-lane-list pt-2" data-e2e="lane-cards">
        <div ref={cardsBox} className="relative">
          {virtual.paddingTop > 0 ? <div aria-hidden="true" style={{ height: virtual.paddingTop }} /> : null}
          <KanbanLaneContext.Provider value={key}>
            <SortableContext id={key} items={ids} strategy={verticalListSortingStrategy}>
              {virtual.items.map((row) => {
                const it = lane.items[row.index]!;
                return (
                  <div key={itemId(it)} {...virtual.rowProps(row.index)} className="pb-2">
                    {renderCard(it, key)}
                  </div>
                );
              })}
            </SortableContext>
          </KanbanLaneContext.Provider>
          {virtual.paddingBottom > 0 ? <div aria-hidden="true" style={{ height: virtual.paddingBottom }} /> : null}
          <WindowRetry virtual={virtual} what="cards" />
        </div>
        {lane.tail}
      </div>
    </section>
  );
}
const Lane = memo(LaneBody) as typeof LaneBody;

/** One band's cards: not windowed, so every arrival, leave and move plays
 *  the kit's row motion (the --row-* clock), but the card a drop placed
 *  here stands (useLandedRows). */
function SwimCards({ children, landed, stillCards }: { children: ReactNode; landed: KanbanId | null; stillCards: boolean }) {
  const host = useRef<HTMLDivElement | null>(null);
  useRowMotion(host, { ...useLandedRows(landed), enter: !stillCards });
  return <div ref={host} className="relative flex flex-col gap-2">{children}</div>;
}

/** A card a drop placed in another lane is a dragged row (DESIGN.md
 *  § Motion rule 5: nothing moves on one): it stands where the pointer let
 *  it go, never rising and fading in as the lane's row insert. While its
 *  write is in flight (`landed`, the card's id in this list) the row motion
 *  leaves it out of its rows. Its siblings still FLIP around it: with the
 *  card left out they are the same rows in the same order, so the drop's
 *  commit changes `relaid` (the card's id), which moves every kept row by
 *  its offset. The commit that hands the card back only re-measures
 *  (`still`), so the row is taken in where it stands instead of arriving a
 *  second time. */
function useLandedRows(landed: KanbanId | null): { still: boolean; rows?: (el: Element) => boolean; relaid?: string } {
  const was = useRef<KanbanId | null>(null);
  const still = was.current !== null && was.current !== landed;
  useLayoutEffect(() => { was.current = landed; });
  if (landed === null) return { still };
  const card = `[data-kanban-item="${CSS.escape(String(landed))}"]`;
  return { still, rows: (el) => !el.matches(card) && !el.querySelector(card), relaid: String(landed) };
}

/** The lanes' first load in the loaded plane's own shape: up to five open
 *  lanes — each its head and two card plates — then the rails that fold by
 *  default, so nothing moves on arrival. */
export function KanbanSkeleton({ lanes, rails = 0 }: { lanes: number; rails?: number }) {
  const open = Math.min(5, lanes);
  const folds = [...Array.from({ length: open }, () => false), ...Array.from({ length: rails }, () => true)];
  return (
    <div className="kit-lanes" style={lanesOf(folds)}>
      {folds.map((rail, i) =>
        rail ? (
          <div key={i} className="kit-lane is-rail" data-region="lane" data-folded="" style={{ gridColumn: laneColumn(i) }}>
            <div className="kit-rail-head"><Skeleton className="h-20 w-3" /></div>
          </div>
        ) : (
          <div key={i} className="kit-lane" data-region="lane" style={{ gridColumn: laneColumn(i) }}>
            <div className="kit-lane-head"><SectionHead level="group" as="div" title={<Skeleton className="h-3 w-20" />} /></div>
            {/* two card plates on the card's own corner */}
            <Skeleton className="mt-2 h-20 w-full rounded-[var(--r-card)]" />
            <Skeleton className="mt-2 h-20 w-full rounded-[var(--r-card)]" />
          </div>
        ),
      )}
    </div>
  );
}
