// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/virtual-rows.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// One windowed row set over a bounded page set (spec 2026-09-06, PR A):
// TanStack Virtual measures the rows on screen, a top and a bottom spacer
// hold the room for the rest, and the NEXT page is requested as the last
// loaded rows enter the window — there is no "load more" button anywhere on
// the surface. The server contract (limit ≤ 200, opaque keyset cursors) is
// untouched; only the client stops painting every loaded row at once.
//
// Rows keep their normal flow (spacer ELEMENTS, not absolute positioning and
// not padding on the rows' parent — a padding change on an ancestor
// suppresses the browser's scroll anchoring, and a row leaving above the
// fold then jumps the reader), so a <table>, a dnd-kit sortable transform
// and the quiet-wire hairlines all keep working; a measured row carries
// `data-index` for the ResizeObserver.
//
// The window is the part of the scroller the SCREEN shows: the desktop shell
// scrolls the view itself, but the body-scrolling mobile shell gives <main>
// no height, so the view grows with its rows, never scrolls, and the
// document carries it past the screen. Taking the view's own rect there
// counted every row as visible and pulled every page (535 backlog rows on a
// phone, where the desktop windows 58+).
import { observeElementOffset, observeElementRect, useVirtualizer, type VirtualItem, type VirtualizerOptions } from "@tanstack/react-virtual";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useViewActive } from "./view-activity";

type ViewOptions = VirtualizerOptions<HTMLElement, Element>;

/** How far into its content the screen shows the scroller: its own scroll
 *  plus however far the page has carried its top above the screen. */
function viewOffset(el: HTMLElement): number {
  return el.scrollTop + Math.max(0, -el.getBoundingClientRect().top);
}

/** The rows' scroller: the view's pane, else the nearest ancestor that
 *  scrolls — a card on the stack (the sprint card's task table) lives
 *  outside every .pm-view. */
function scrollParent(el: HTMLElement | null): HTMLElement | null {
  const view = el?.closest<HTMLElement>(".pm-view");
  if (view) return view;
  for (let p = el?.parentElement; p; p = p.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(p).overflowY)) return p;
  }
  return null;
}

/** The scroller's box, never taller than the screen. */
const observeViewRect: ViewOptions["observeElementRect"] = (instance, cb) => {
  const el = instance.scrollElement;
  const win = instance.targetWindow;
  if (!el || !win) return;
  const fit = () => {
    const r = el.getBoundingClientRect();
    cb({ width: Math.round(r.width), height: Math.round(Math.min(r.height, win.innerHeight)) });
  };
  const stop = observeElementRect(instance, fit);
  win.addEventListener("resize", fit, { passive: true });
  return () => {
    stop?.();
    win.removeEventListener("resize", fit);
  };
};

/** The scroller's own scroll and the page's both move the window. */
const observeViewOffset: ViewOptions["observeElementOffset"] = (instance, cb) => {
  const el = instance.scrollElement;
  const win = instance.targetWindow;
  if (!el || !win) return;
  const stop = observeElementOffset(instance, (_, scrolling) => cb(viewOffset(el), scrolling));
  let settle = 0;
  const onPage = () => {
    cb(viewOffset(el), true);
    win.clearTimeout(settle);
    settle = win.setTimeout(() => cb(viewOffset(el), false), instance.options.isScrollingResetDelay);
  };
  win.addEventListener("scroll", onPage, { passive: true });
  return () => {
    stop?.();
    win.clearTimeout(settle);
    win.removeEventListener("scroll", onPage);
  };
};

/** A scroller that can scroll takes the move; one that grows with its rows
 *  hands it to the page. */
const scrollView: ViewOptions["scrollToFn"] = (offset, { adjustments = 0, behavior }, instance) => {
  const el = instance.scrollElement;
  if (!el) return;
  const by = offset + adjustments - viewOffset(el);
  if (el.scrollHeight > el.clientHeight) el.scrollTo({ top: el.scrollTop + by, behavior });
  else if (by) instance.targetWindow?.scrollBy({ top: by, behavior });
};

export interface VirtualRowsOptions {
  count: number;
  /** Estimated row height before it is measured. */
  estimate: number;
  overscan?: number;
  /** The scroll container; omitted, the nearest `.pm-view` above the rows. */
  scrollRef?: RefObject<HTMLElement | null>;
  hasNextPage?: boolean;
  isFetchingNextPage?: boolean;
  fetchNextPage?: () => unknown;
  /** The last next-page request failed (TanStack's isFetchNextPageError):
   *  automatic continuation stops until an explicit retry. */
  nextPageError?: boolean;
  /** How many pages the set holds (TanStack's `data.pages.length`): a page
   *  that arrived without adding a visible row still moves the window on. */
  loaded?: number;
  /** How many rows before the end ask for the next page. */
  threshold?: number;
  /** The keyboard-focused row: scrolled into the window when it left it. */
  focusIndex?: number;
}

export interface VirtualRows {
  /** The element holding the rows (and the spacers). */
  containerRef: (el: HTMLElement | null) => void;
  items: VirtualItem[];
  paddingTop: number;
  paddingBottom: number;
  /** Spread onto every rendered row so its real height is measured. */
  rowProps: (index: number) => { "data-index": number; ref: (el: Element | null) => void };
  scrollToIndex: (index: number) => void;
  /** The next page failed and more rows exist: the surface offers a retry. */
  stalled: boolean;
  /** Stalled because pages kept arriving without a visible row. */
  drained: boolean;
  retry: () => void;
}

const DEFAULT_THRESHOLD = 8;
/** Pages the window will pull without a single new visible row before it
 *  hands continuation back to the reader. */
const QUIET_PAGES = 3;
const FOCUSABLE = "button, a[href], input, [tabindex]";

/** Whether the last hand on the page was a key (J, K, an arrow): the row
 *  focus follows draws the keyboard's ring only then. A view picked with
 *  the mouse focuses its first row too, and a script's focus would paint
 *  the accent ring on it as if a key had walked there (owner, 2026-12-07:
 *  the red ring when switching views). */
let keyLed = false;
if (typeof window !== "undefined") {
  window.addEventListener("keydown", (e) => { if (!e.metaKey && !e.ctrlKey) keyLed = true; }, true);
  window.addEventListener("pointerdown", () => { keyLed = false; }, true);
}

export function useVirtualRows(opts: VirtualRowsOptions): VirtualRows {
  const container = useRef<HTMLElement | null>(null);
  const [margin, setMargin] = useState(0);
  // A hidden view (the deck keeps visited views mounted, display: none) has
  // no scroll rect: the virtualizer would paint nothing, the rows would
  // collapse and the scroller would lose its position — and its rows. While
  // the view is hidden the last painted window stays exactly as it was.
  const active = useViewActive();
  const frozen = useRef<{ items: VirtualItem[]; paddingTop: number; paddingBottom: number } | null>(null);
  const { scrollRef } = opts;
  const getScrollElement = useCallback(
    () => scrollRef?.current ?? scrollParent(container.current),
    [scrollRef],
  );
  const virtualizer = useVirtualizer({
    count: opts.count,
    getScrollElement,
    observeElementRect: observeViewRect,
    observeElementOffset: observeViewOffset,
    scrollToFn: scrollView,
    // The first attach scrolls to this offset: the page's carry, so a list
    // mounting on a phone scrolled down never pulls the page back up.
    initialOffset: () => {
      const el = getScrollElement();
      return el ? viewOffset(el) - el.scrollTop : 0;
    },
    estimateSize: () => opts.estimate,
    overscan: opts.overscan ?? 10,
    scrollMargin: margin,
    // A hidden view's ResizeObserver reports every row as 0px; taking that
    // would re-measure every row on return and shove the scroll position by
    // the sum. A zero reading keeps the last real size.
    measureElement: (el, entry, instance) => {
      const h = entry?.borderBoxSize?.[0]?.blockSize ?? el.getBoundingClientRect().height;
      if (h > 0) return h;
      const i = instance.indexFromElement(el);
      return instance.measurementsCache[i]?.size ?? opts.estimate;
    },
  });

  // The rows rarely start at the scroller's top (a kicker, a sprint head,
  // another pane above): the offset is the virtualizer's scroll margin, and
  // it moves whenever something above the rows changes height.
  useLayoutEffect(() => {
    const el = container.current;
    const scroller = getScrollElement();
    if (!el || !scroller || !active) return;
    const next = Math.round(el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop);
    if (Math.abs(next - margin) > 1) setMargin(next);
  });

  const live = virtualizer.getVirtualItems();
  const total = virtualizer.getTotalSize();
  const liveFirst = live[0];
  const liveLast = live[live.length - 1];
  const window = {
    items: live,
    paddingTop: liveFirst ? liveFirst.start - margin : 0,
    paddingBottom: liveLast ? Math.max(0, total - (liveLast.end - margin)) : 0,
  };
  // On the render that re-activates the view the virtualizer still holds the
  // hidden (zero) rect and paints nothing: keep the frozen window until the
  // ResizeObserver hands it real rows again, or the scroller collapses and
  // clamps its scroll position to the top.
  const stale = active && live.length === 0 && opts.count > 0 && !!frozen.current;
  if (active && !stale) frozen.current = window;
  const { items, paddingTop, paddingBottom } = (active && !stale) || !frozen.current ? window : frozen.current;
  const last = items[items.length - 1];

  // The next page arrives as the end of the loaded rows enters the window —
  // and keeps arriving while the window is not yet full.
  const lastIndex = last?.index ?? -1;
  const { hasNextPage, isFetchingNextPage, fetchNextPage, count, nextPageError } = opts;
  const loaded = opts.loaded ?? 0;
  const threshold = opts.threshold ?? DEFAULT_THRESHOLD;
  // One request per window position AND consumed page: a page is asked for
  // when the window reaches a new end or a page arrived (even one that
  // added no visible row — a client-side narrowing may drop a whole page),
  // never again because a fetch merely finished — so a failed continuation
  // (retries exhausted, hasNextPage still true) cannot loop. A set that
  // keeps arriving without growing the visible rows stalls after a few
  // pages instead of draining: the reader continues explicitly.
  const asked = useRef<string | null>(null);
  const quiet = useRef<{ count: number; pages: number }>({ count, pages: 0 });
  const [drained, setDrained] = useState(false);
  // A visible-row change, or a set that starts over (fewer loaded pages
  // than before: a new filter, sprint or project under the same view),
  // ends any quiet-page stall — it measured a query that is gone.
  const seenLoaded = useRef(loaded);
  useEffect(() => {
    const restarted = loaded < seenLoaded.current;
    seenLoaded.current = loaded;
    if (quiet.current.count !== count || restarted) {
      quiet.current = { count, pages: 0 };
      if (restarted) asked.current = null;
      setDrained(false);
    }
  }, [count, loaded]);
  useEffect(() => {
    if (!active || !hasNextPage || isFetchingNextPage || !fetchNextPage || nextPageError || drained) return;
    if (!(count === 0 || lastIndex >= count - 1 - threshold)) return;
    const key = `${count}:${lastIndex}:${loaded}`;
    if (asked.current === key) return;
    if (quiet.current.count === count && quiet.current.pages >= QUIET_PAGES) {
      setDrained(true);
      return;
    }
    asked.current = key;
    quiet.current = { count, pages: quiet.current.count === count ? quiet.current.pages + 1 : 1 };
    void fetchNextPage();
  }, [active, lastIndex, count, loaded, hasNextPage, isFetchingNextPage, fetchNextPage, threshold, nextPageError, drained]);
  const stalled = (!!nextPageError || drained) && !!hasNextPage && !isFetchingNextPage;
  const retry = useCallback(() => {
    asked.current = null;
    quiet.current = { count: -1, pages: 0 };
    setDrained(false);
    void fetchNextPage?.();
  }, [fetchNextPage]);

  // j/k walk the whole loaded order (registerVisible), not the window: a
  // focused row outside it is scrolled in, then focused once it is painted —
  // never stealing focus from the panel or a field.
  const focusIndex = opts.focusIndex ?? -1;
  const inWindow = focusIndex >= 0 && items.some((i) => i.index === focusIndex);
  useEffect(() => {
    if (active && focusIndex >= 0 && !inWindow) virtualizer.scrollToIndex(focusIndex, { align: "auto" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusIndex, active]);
  useEffect(() => {
    if (!active || focusIndex < 0 || !inWindow) return;
    const el = container.current;
    const scroller = getScrollElement();
    if (!el || !scroller) return;
    const focused = document.activeElement;
    // Focus is handed over from another task row of the same view (j/k
    // crossing board lanes), never taken from the panel, an editor or a
    // field.
    const view = scroller.closest<HTMLElement>(".pm-view") ?? scroller;
    if (focused && focused !== document.body && (!view.contains(focused) || focused.matches("input, textarea, select, [contenteditable]"))) return;
    const row = el.querySelector<HTMLElement>(`[data-index="${focusIndex}"]`);
    const carrier = row?.matches("[data-task-id]") ? row : row?.querySelector<HTMLElement>("[data-task-id]");
    // A row that is not itself focusable (an intake <li>) hands focus to
    // its first control — the title button.
    const target = carrier && (carrier.matches(FOCUSABLE) ? carrier : carrier.querySelector<HTMLElement>("button") ?? carrier.querySelector<HTMLElement>(FOCUSABLE));
    if (!row || !target || target === focused) return;
    // Painted is not visible: the overscan rows sit outside the scroller's
    // viewport, so a row is brought into view as focus MOVES to it — never
    // on a re-render around a row that already holds focus (a live move
    // must not nudge the lane).
    const r = row.getBoundingClientRect();
    const v = scroller.getBoundingClientRect();
    const bottom = Math.min(v.bottom, document.documentElement.clientHeight);
    if (r.top < Math.max(v.top, 0) || r.bottom > bottom) row.scrollIntoView({ block: "nearest" });
    target.focus({ preventScroll: true, focusVisible: keyLed } as FocusOptions);
  }, [active, focusIndex, inWindow, getScrollElement]);

  const containerRef = useCallback((el: HTMLElement | null) => {
    container.current = el;
  }, []);
  const measure = virtualizer.measureElement;
  const rowProps = useCallback((index: number) => ({ "data-index": index, ref: measure }), [measure]);
  const scrollToIndex = useCallback((index: number) => virtualizer.scrollToIndex(index, { align: "auto" }), [virtualizer]);

  return { containerRef, items, paddingTop, paddingBottom, rowProps, scrollToIndex, stalled, drained, retry };
}
