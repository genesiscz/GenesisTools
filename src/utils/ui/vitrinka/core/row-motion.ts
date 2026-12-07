// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/row-motion.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Lists move as one (DESIGN.md § Motion, rule 5; the --row-* clock): the
// motion TaskList, ItemList and the Kanban's lanes carry built in, so a page
// that renders rows gets it without asking.
//
//   insert   — 18 / 32 arrive: the new row rises --distance-base and fades
//              in on --row-in-dur, while the rows under it FLIP down from
//              where they stood (the height opening); it paints only in
//              the room they open (./row-room), never over them;
//   remove   — reverse arrive: the row's ghost fades on --row-out-dur where
//              it stood WHILE the rows under it FLIP up on --row-move-dur
//              (the height closing) — overlapped, so the whole remove ends
//              within --duration-fast (DESIGN.md § Motion rule 11);
//   reorder  — 01 FLIP: every kept row glides from its old place on
//              --row-move-dur · --resize-ease.
//
// The list's direct children are its rows; each is known by its element
// (React keeps a keyed row's node), measured after every commit of the list
// (offsetTop: layout, never a transform in flight). Still, by rule 1: the
// first paint, a replacement (no row kept), a swap of more than a handful
// of rows, a list a virtualiser or a drag positions (an inline transform,
// top or position on any row, now or at the last commit: dnd-kit owns that
// motion), and anything with motion off (reduced motion, press mode); a row
// a feed arrives itself (Arrive, t-arrive-tail) keeps its own rise.
// Transforms, opacity and clip-path only, so nothing relayouts while it
// plays; a row that grew is revealed from its old box (./row-room), and
// every clip is released as its motion lands (a focus ring or an in-row
// popover is cut for that slide at most; menus are portalled).
//
// A WINDOWED list (padding spacers, its rows in flow) moves the same way
// through `useWindowRowMotion` (its own leaf, ./window-row-motion): only
// a commit that changed its row model plays, never one that scrolled the
// window (D351, D357).
import { useLayoutEffect, useRef, type RefObject } from "react";
import { motionOff, token, tokenMs } from "./motion";

export interface Spot { top: number; left: number; width: number; height: number }
interface Snapshot { rows: Element[]; spots: Map<Element, Spot>; held: boolean; at: number }

/** Past this many rows a list neither measures nor moves. */
const MAX_ROWS = 200;
/** More inserts and removes than this in one commit is a swap: still. */
const MAX_CHANGES = 8;
export const GHOST = "data-row-ghost";

// What plays only once rows move (./row-room: the rooms a moving row paints
// in, a removed row's ghost) loads beside the PM first paint, never in it.
// Until it lands every commit lands still (rule 1), never unclipped; a
// chunk that fails to load reaches the page's unhandled-rejection report
// and the list stays still.
let room: typeof import("./row-room") | undefined;
void import("./row-room").then((m) => { room = m; });

const playing = new WeakMap<Element, Animation[]>();

function stop(el: Element) {
  for (const a of playing.get(el) ?? []) a.cancel();
  playing.delete(el);
}

function run(el: Element, frames: Keyframe[], duration: number, easing: string): Animation | null {
  if (typeof (el as HTMLElement).animate !== "function") return null;
  const a = (el as HTMLElement).animate(frames, { duration, easing, fill: "backwards" });
  playing.set(el, [...(playing.get(el) ?? []), a]);
  a.addEventListener("finish", () => playing.set(el, (playing.get(el) ?? []).filter((x) => x !== a)));
  return a;
}

/** A row a feed arrives itself (Arrive, `t-arrive-tail`): its rise is its own. */
const arrives = (el: Element) => el.classList.contains("t-arrive") || el.classList.contains("t-arrive-tail") || !!el.querySelector(":scope > .t-arrive");

/** A row a virtualiser or a drag places itself. */
const placed = (el: Element | null) => el instanceof HTMLElement && !!(el.style.transform || el.style.top || el.style.position);
// A row is held when it, or the card it wraps (a windowed lane's row box
// around its sortable card), carries a drag's or a virtualiser's place.
const held = (el: Element) => placed(el) || placed(el.firstElementChild);

function measure(rows: readonly Element[]): Map<Element, Spot> {
  const spots = new Map<Element, Spot>();
  for (const r of rows) {
    const e = r as HTMLElement;
    spots.set(r, { top: e.offsetTop, left: e.offsetLeft, width: e.offsetWidth, height: e.offsetHeight });
  }
  return spots;
}

/** Takes away the ghosts still fading that show `selector`: a row that comes
 *  straight back (a refused move rolled home) must never stand beside its
 *  own leaving ghost, a twin to every query for it. */
export function dropGhosts(selector: string, root?: ParentNode): void {
  const within = root ?? (typeof document === "undefined" ? null : document);
  if (!within) return;
  for (const g of within.querySelectorAll(`[${GHOST}]`)) if (g.matches(selector) || g.querySelector(selector)) g.remove();
}

/** The row motion of the list `host` holds: call it in the list's
 *  component, its host `position: relative` (the ghosts stand in it).
 *  `rows` picks the children that are rows (all of them by default).
 *  `still`: this commit only re-measures (a windowed list's scroll moved
 *  its window — rule 5's virtualised rows never move); the next commit
 *  that changes the rows plays from here. `relaid`: a key whose change
 *  FLIPs every kept row by its move even when no row came, went or swapped
 *  — a row that resized in place (a Board lane folding to its rail) moves
 *  its siblings; the first key is still (rule 1). `windowed`: the host
 *  paints a window of a longer list (D351; the owner's call, D357). Past
 *  MAX_CHANGES the first MAX_CHANGES rows that came or went, in document
 *  order, play and the rest land still, instead of the whole commit
 *  standing; and a kept row's move is read on the SCREEN, because the
 *  window scrolls under the browser's scroll anchoring: a change above the
 *  screen leaves the painted rows where the eye has them. */
export function useRowMotion(host: RefObject<HTMLElement | null>, opts: { off?: boolean; still?: boolean; rows?: (el: Element) => boolean; relaid?: string; windowed?: boolean; enter?: boolean } = {}) {
  const last = useRef<Snapshot | null>(null);
  const laid = useRef(opts.relaid);
  const { off = false, still = false, rows: isRow, relaid, windowed = false, enter = true } = opts;
  useLayoutEffect(() => {
    const el = host.current;
    const relay = laid.current !== relaid;
    laid.current = relaid;
    if (!el || off) { last.current = null; return; }
    const rows = [...el.children].filter((c) => !c.hasAttribute(GHOST) && (!isRow || isRow(c)));
    const holds = rows.some(held);
    const prev = last.current;
    const spots = rows.length <= MAX_ROWS && !holds ? measure(rows) : new Map<Element, Spot>();
    const at = windowed ? el.getBoundingClientRect().top : 0;
    last.current = { rows, spots, held: holds, at };
    if (still || !prev || holds || prev.held || !spots.size || !prev.spots.size || motionOff()) return;
    const before = new Set(prev.rows);
    const now = new Set(rows);
    let added = rows.filter((r) => !before.has(r));
    let gone = prev.rows.filter((r) => !now.has(r));
    const kept = rows.filter((r) => before.has(r));
    if (!kept.length) return;
    if (added.length + gone.length > MAX_CHANGES) {
      if (!windowed) return;
      const top = (r: Element) => (spots.get(r) ?? prev.spots.get(r))?.top ?? 0;
      const first = new Set([...added, ...gone].sort((a, b) => top(a) - top(b)).slice(0, MAX_CHANGES));
      added = added.filter((r) => first.has(r));
      gone = gone.filter((r) => first.has(r));
    }
    const keptBefore = prev.rows.filter((r) => now.has(r));
    const reordered = kept.some((r, i) => keptBefore[i] !== r);
    if (!(enter && added.length) && !gone.length && !reordered && !relay) return;
    if (!room) return;
    const move = tokenMs("--row-move-dur");
    // The rows under a removed one close up while it fades (rule 11: the
    // frequent path ends within --duration-fast), never after it.
    for (const r of gone) {
      const at = prev.spots.get(r);
      if (at) room.ghost(el, r, at);
    }
    for (const r of kept) {
      const was = prev.spots.get(r);
      const is = spots.get(r);
      if (!was || !is) continue;
      const dx = was.left - is.left;
      // A row its host never moved stays; one it did moves by what the eye
      // saw: its move in the host plus the host's own on the screen.
      const dy = was.top === is.top ? 0 : was.top - is.top + prev.at - at;
      if (Math.abs(dy) < 1 && Math.abs(dx) < 1) continue;
      stop(r);
      run(r, [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], move, token("--resize-ease"));
    }
    if (enter) riseRows(added);
    room.clipRows(rows, kept, enter ? added : [], prev.spots, spots, prev.at - at, stop, run, arrives);
  });
}

/** The row insert (18 / 32 arrive) on `rows`: each rises --distance-base
 *  and fades in on --row-in-dur; a row a feed arrives itself keeps its own. */
function riseRows(rows: readonly Element[]) {
  const rise = token("--distance-base");
  const dur = tokenMs("--row-in-dur");
  const smooth = token("--ease-smooth-out");
  for (const r of rows) {
    if (arrives(r)) continue;
    stop(r);
    run(r, [{ opacity: 0, transform: `translateY(${rise})` }, { opacity: 1, transform: "none" }], dur, smooth);
  }
}

/** A body that unfolds in place (a Board lane opening from its rail, rule
 *  6's windowed precedent): the first MAX_CHANGES rows `host` holds rise on
 *  the row insert, the rest stand still. Rows not there yet (a virtualiser
 *  paints them a commit later) rise as they land, once. A spacer
 *  (aria-hidden) is never a row. Returns the disarm. Motion off: nothing. */
export function riseArrivals(host: Element | null, isRow?: (el: Element) => boolean): () => void {
  if (!host || motionOff()) return () => undefined;
  const rows = () => [...host.children].filter((el) => el.getAttribute("aria-hidden") !== "true" && !el.hasAttribute(GHOST) && (!isRow || isRow(el)));
  const now = rows();
  if (now.length) {
    riseRows(now.slice(0, MAX_CHANGES));
    return () => undefined;
  }
  if (typeof MutationObserver === "undefined") return () => undefined;
  const watch = new MutationObserver(() => {
    const fresh = rows();
    if (!fresh.length) return;
    watch.disconnect();
    riseRows(fresh.slice(0, MAX_CHANGES));
  });
  watch.observe(host, { childList: true });
  return () => watch.disconnect();
}

/** The rows after `box` in its host, in document order. */
function following(box: Element): Element[] {
  const out: Element[] = [];
  for (let n = box.nextElementSibling; n; n = n.nextElementSibling) out.push(n);
  return out;
}

/** A windowed list's fold (PM loop D351, convergence RM16): a virtualiser
 *  places the rows, so useRowMotion leaves them still (rule 5), but the
 *  chevron that turns has a body that unfolds (rule 6). Called as the fold
 *  opens — before its commit — with the fold's own row box (a direct child
 *  of the windowed host): the next commit that lands rows after the box
 *  (at once from the cache, or once the fold's read answers) plays the row
 *  insert on the first MAX_CHANGES of them in document order; the rest,
 *  and every row already there, stand still. A spacer (aria-hidden) is
 *  never a row. Returns the disarm (the fold closing, unmounting); it
 *  disarms itself after that one play. Motion off: nothing. */
export function revealAfter(box: Element | null): () => void {
  const host = box?.parentElement;
  if (!box || !host || motionOff() || typeof MutationObserver === "undefined") return () => undefined;
  const before = new Set(following(box));
  const watch = new MutationObserver(() => {
    if (!box.isConnected) { watch.disconnect(); return; }
    const fresh = following(box).filter((el) => !before.has(el) && el.getAttribute("aria-hidden") !== "true" && !el.hasAttribute(GHOST));
    if (!fresh.length) return;
    watch.disconnect();
    riseRows(fresh.slice(0, MAX_CHANGES));
  });
  watch.observe(host, { childList: true });
  return () => watch.disconnect();
}
