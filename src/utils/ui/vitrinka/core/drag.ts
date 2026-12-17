// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/drag.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The ONE drag core (polish loop 7, K7-20, P233): the sensor set and the
// drop animation every sortable surface reads — the kit Kanban, and the PM
// List, Backlog and Board — so a drag starts, a finger waits and a card
// lands the same way everywhere (the set was pasted four times with two
// tolerances, and one drop glided on a literal 160ms ease-out).
//
//   pointer   — a mouse or a pen: a 4px move before the drag starts (a
//               click stays a click); never a finger;
//   touch     — a finger: a 200ms press, 8px of tolerance (a scroll stays a
//               scroll), and the release of a lift is never a tap;
//   keyboard  — space to lift, the arrows to move (sortable's coordinates).
//
// The drop rides the motion tokens (--row-move-dur on --ease-smooth-out),
// none with motion off; the siblings a drag pushes aside FLIP on the same
// clock (`sortableTransition`: 01 FLIP, --row-move-dur · --resize-ease —
// DESIGN.md § Motion, reorder, regroup, drag siblings). LAZY-ONLY: @dnd-kit is not on the PM first
// paint, so only a lazy module (Kanban, a lane's view) imports this file.
import { useMemo } from "react";
import { KeyboardSensor, PointerSensor, TouchSensor, defaultAnnouncements, pointerWithin, useSensor, useSensors, type Announcements, type Collision, type CollisionDetection, type DragEndEvent, type DropAnimation, type DroppableContainer, type KeyboardCoordinateGetter, type Over, type SensorDescriptor, type SensorOptions, type UniqueIdentifier } from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { motionOff, token, tokenMs } from "./motion";

/** A finger's lift is never the tap that opens the thing. Under a finger a
 *  held item selects nothing (app.css, the sortable rule), so iOS ends a hold
 *  released in place with a click, later than dnd-kit's own 50ms guard: a
 *  card that was only lifted opened. The release's click is the one that
 *  lands on the lifted item within half a second, before any new press;
 *  that one goes nowhere. A click anywhere else, a new press and a keyboard
 *  or assistive activation are never the release, and pass. */
export function eatReleaseClick(source: Node | null): void {
  const done = () => {
    window.clearTimeout(timer);
    document.removeEventListener("click", eat, true);
    document.removeEventListener("pointerdown", done, true);
  };
  const eat = (e: Event) => {
    done();
    if (!source || !(e.target instanceof Node) || !source.contains(e.target)) return;
    e.stopPropagation();
    e.preventDefault();
  };
  const timer = window.setTimeout(done, 500);
  document.addEventListener("click", eat, true);
  document.addEventListener("pointerdown", done, true);
}

interface LiftProps { activeNode: { node: { current: HTMLElement | null } }; onStart(...at: never[]): void; onEnd(): void }
/** The sensor's props with the release guard on its lift. */
function guardRelease<P extends LiftProps>(props: P): P {
  let lifted = false;
  return {
    ...props,
    onStart: (...at: Parameters<P["onStart"]>) => { lifted = true; props.onStart(...at); },
    onEnd: () => { if (lifted) eatReleaseClick(props.activeNode.node.current); props.onEnd(); },
  };
}
/** The pointer sensor for a mouse and a pen only. A finger is a pointer too,
 *  and its pointerdown reaches dnd-kit before its touchstart: the pointer
 *  sensor took every touch, so a finger lifted a card on a 4px move (the
 *  start of a scroll) and a hold lifted nothing, it selected the card's
 *  words. Left to the touch sensor, a finger holds to lift and a move
 *  scrolls. */
export class MousePointerSensor extends PointerSensor {
  static override activators: typeof PointerSensor.activators = PointerSensor.activators.map((activator) => ({
    ...activator,
    handler: (event, options) => event.nativeEvent.pointerType !== "touch" && activator.handler(event, options),
  }));
}
class FingerTouchSensor extends TouchSensor {
  constructor(props: ConstructorParameters<typeof TouchSensor>[0]) { super(guardRelease(props)); }
}

/** The sensor set: pointer (distance 4; a mouse or a pen), touch (a finger:
 *  delay 200, tolerance 8 —
 *  `touchTolerance` widens it for a dense lane), keyboard (sortable's
 *  coordinates; `keyboardCoordinates` wraps them for a surface whose places
 *  move under a held block, the document editor's panned canvas), each step
 *  read from where the last rendered move left the item (steppedFrom). */
const POINTER_OPTIONS = { activationConstraint: { distance: 4 } };

export function useDragSensors(opts: { touchTolerance?: number; keyboardCoordinates?: KeyboardCoordinateGetter } = {}): SensorDescriptor<SensorOptions>[] {
  // Each option object keeps its identity between renders: useSensor memoizes on it, and a new sensor set gives
  // dnd-kit a new context value, which re-renders every draggable row of the surface on any render of its parent.
  const tolerance = opts.touchTolerance ?? 8;
  const coordinates = opts.keyboardCoordinates ?? sortableKeyboardCoordinates;
  const touchOptions = useMemo(() => ({ activationConstraint: { delay: 200, tolerance } }), [tolerance]);
  const keyOptions = useMemo(() => ({ coordinateGetter: steppedFrom(coordinates) }), [coordinates]);
  return useSensors(
    useSensor(MousePointerSensor, POINTER_OPTIONS),
    useSensor(FingerTouchSensor, touchOptions),
    useSensor(KeyboardSensor, keyOptions),
  );
}

/** A row list's collision: the row under the pointer, else `fallback` (the
 *  keyboard, or a pointer between rows). The lifted ghost is a card, taller
 *  and narrower than a row, so a measure from its rect lands on the dragged
 *  row itself and the drop ranks nothing. */
export function pointerFirst(fallback: CollisionDetection): CollisionDetection {
  return (args) => {
    const hits = pointerWithin(args);
    return hits.length ? hits : fallback(args);
  };
}

/** Where a drag ends: what every drop handler and drop monitor reads in
 *  place of `e.over`. dnd-kit's `over` is state its effect sets after the
 *  render that moved the held item, so it trails that render by a task of
 *  its own; the collisions are that render's, and `over` is only ever their
 *  first, once it lands. A key's move renders before the next key runs
 *  (React's discrete lane, drained in the key's microtasks), its `over`
 *  does not: on a busy page the drop key overtook it, and a card that stood
 *  over In progress dropped as never moved from To do, or one arrow behind
 *  (vt-3097). So a keyboard drag ends on the first collision, as dnd-kit
 *  would set it (none without a measured rect); a pointer drag on `over`. */
export function dragEndOver(e: Pick<DragEndEvent, "activatorEvent" | "collisions" | "over">): Over | null {
  return e.activatorEvent?.type === "keydown" ? renderedOver(e.collisions) : e.over;
}

/** A drop and its words read one place. dnd-kit's own words for a drag
 *  (`defaultAnnouncements`), but the end's name where the drop landed:
 *  dnd-kit announces the end with its `over`, still a task behind on a
 *  busy page, so the live region said a row was dropped where it stood one
 *  arrow back while the drop ranked it where the last arrow put it
 *  (vt-3097). A drop handler reads its place with `end` (dragEndOver),
 *  which holds it for the words: dnd-kit calls the DndContext's onDragEnd
 *  before its live region's monitor, in the same batch. The words read it
 *  once; an end no handler placed says dnd-kit's own. */
export function dropWords(names?: DragNames): { end: (e: Pick<DragEndEvent, "activatorEvent" | "collisions" | "over">) => Over | null; announcements: Announcements } {
  let placed: { over: Over | null } | null = null;
  const words = names ? namedAnnouncements(names) : defaultAnnouncements;
  return {
    end: (e) => {
      const over = dragEndOver(e);
      placed = { over };
      return over;
    },
    announcements: {
      ...words,
      onDragEnd: ({ active, over }) => {
        const at = placed ? placed.over : over;
        placed = null;
        return words.onDragEnd({ active, over: at });
      },
    },
  };
}

/** dropWords for one DndContext: `end` in its onDragEnd, `announcements`
 *  in its `accessibility`; the same pair while `names` keeps its identity
 *  (a host builds it with useMemo). */
export function useDropWords(names?: DragNames): ReturnType<typeof dropWords> {
  return useMemo(() => dropWords(names), [names]);
}

/** What a drag's words name, in a person's words. dnd-kit says a row by its
 *  id, which on a tree is a key path ("w_a>w_b"): a screen reader heard
 *  "Draggable item w_a>w_b was dropped." (w_ay1a5sjb). */
export interface DragNames {
  /** The moved thing, or the droppable under it: its title. Undefined says
   *  the id, as dnd-kit would. */
  item: (id: UniqueIdentifier) => string | undefined;
  /** Where a drop lands now, completing "… is" and "… was dropped"
   *  ("into Payment step", "before Coupon field", "at the top"). Read at each
   *  announcement, so a surface whose places are not droppables (the row
   *  under the pointer) says its own; null or undefined falls back to the
   *  droppable dnd-kit names, or to nothing. */
  place?: (over: Over | null) => string | null | undefined;
}

/** dnd-kit's announcements, with the moved thing and where it lands by name. */
export function namedAnnouncements(names: DragNames): Announcements {
  const said = (id: UniqueIdentifier) => {
    const name = names.item(id);
    return name ? `"${name}"` : `item ${String(id)}`;
  };
  const where = (over: Over | null) => names.place?.(over) ?? (over ? `over ${said(over.id)}` : null);
  return {
    onDragStart: ({ active }) => `Picked up ${said(active.id)}.`,
    onDragOver: ({ active, over }) => {
      const at = where(over);
      return at ? `${said(active.id)} is ${at}.` : `${said(active.id)} is no longer over a place to drop it.`;
    },
    onDragEnd: ({ active, over }) => {
      const at = where(over);
      return at ? `${said(active.id)} was dropped ${at}.` : `${said(active.id)} was dropped.`;
    },
    onDragCancel: ({ active }) => `Dragging was cancelled. ${said(active.id)} went back to its place.`,
  };
}

/** The `over` the last rendered move implies: its first collision, as
 *  dnd-kit sets it (none without a measured rect). */
function renderedOver(collisions: Collision[] | null | undefined): Over | null {
  const hit = collisions?.[0]?.data?.droppableContainer as DroppableContainer | undefined;
  return hit?.rect.current ? { id: hit.id, rect: hit.rect.current, data: hit.data, disabled: hit.disabled } : null;
}

/** A keyboard step reads `over` as the last rendered move left it, never
 *  dnd-kit's state a task behind: sortable's getter skips the place the
 *  held item is already over, and a tall card stepped down onto a shorter
 *  one stands above that one's top, so the next arrow found it again and,
 *  with `over` still the place before, stepped onto it a second time — an
 *  arrow lost whenever keys came faster than the page (vt-3097). */
const steppedFrom = (getter: KeyboardCoordinateGetter): KeyboardCoordinateGetter => (event, args) =>
  getter(event, { ...args, context: { ...args.context, over: renderedOver(args.context.collisions) } });

/** The drop's glide on the row clock; null (no glide) with motion off. */
export function dropAnimation(reduced: boolean): DropAnimation | null {
  return reduced || motionOff() ? null : { duration: tokenMs("--row-move-dur"), easing: token("--ease-smooth-out") };
}

/** The FLIP the siblings of a dragged card or row glide by (useSortable's
 *  `transition`); null (they jump) with motion off. */
export function sortableTransition(reduced: boolean): { duration: number; easing: string } | null {
  return reduced || motionOff() ? null : { duration: tokenMs("--row-move-dur"), easing: token("--resize-ease") };
}
