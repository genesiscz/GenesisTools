// Copied from vitrinka/internal/web/src/kit/atoms/motion.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// kit/atoms/motion — the React faces of the motion vocabulary (Reader v2
// D12, vt-2070): the transitions.dev snippets a status, a count or a feed
// needs, each on its app.css `.t-*` rules and the :root tokens they read.
// Reach for these before writing a keyframe of your own:
//
//   TextSwap      a word that changes in place (a state, a PR's checks):
//                 the old one leaves up through a blur, the new one rises in
//                 behind it (04, text states swap)
//   IconSwap      two glyphs in one slot (a spinner becoming a check, a
//                 state dot changing colour): cross-fade, blur, scale (09)
//   NumberPop     a count that changes: its digits ride in from below (02)
//   ClockPop      a running clock's minute: only its changed digits ride
//                 in (02); its own leaf, ./clock-pop, off the PM first paint
//   ThinkingLine  a status that is still working: shimmers while it holds,
//                 swaps when the stage changes (28); its own leaf,
//                 ./thinking-line, off the PM first paint
//   Shimmer       one line still being produced (15)
//   SuccessCheck  a done moment's stroke-drawn check (10)
//   StreamWords   streamed words resolving one by one (30)
//   useArrivals   which rows of a live feed arrived after it first painted
//                 (texts reveal / banner stacking, 18 + 32)
//
// Every one is quiet on first paint — only a CHANGE moves — and kit/core/motion
// `motionOff()` (reduced motion, press) lands the new state at once.

import React, { Children, Fragment, cloneElement, isValidElement, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { motionOff, tokenMs } from "../core/motion";
import { cn } from "../core/cn";

/** The previous value's layer while a swap plays: set on a key change (never
 *  on mount, never with motion off), cleared once `lasts()` ms have run — the
 *  whole swap, delays and staggers included. Read only when a swap starts, so
 *  a list of quiet rows never touches the computed style. Exported for a
 *  mark that paints its own two layers (domain/state-dot) instead of
 *  wrapping its node in TextSwap / IconSwap. */
export function useSwap<T = ReactNode>(k: string, node: T, lasts: () => number): { k: string; n: number; prev: T | null; prevOn: boolean } {
  const [s, set] = useState<{ k: string; n: number; prev: T | null; prevOn: boolean }>({ k, n: 0, prev: null, prevOn: false });
  // the node the current key last painted: the leaving layer's content
  const last = useRef(node);
  if (k !== s.k) set({ k, n: s.n + 1, prev: last.current, prevOn: !motionOff() });
  const wait = useRef(lasts);
  useLayoutEffect(() => { last.current = node; wait.current = lasts; });
  useEffect(() => {
    if (!s.prevOn) return undefined;
    const n = s.n;
    const t = window.setTimeout(() => set((cur) => (cur.n === n ? { ...cur, prev: null, prevOn: false } : cur)), wait.current());
    return () => window.clearTimeout(t);
  }, [s.n, s.prevOn]);
  return s;
}

/** transitions.dev text states swap (04): `k` is what the text says (a state
 *  key); a new `k` sends the painted text up and out through a blur while the
 *  new one rises in behind it. Same `k`, new children: a plain update. */
export function TextSwap({ k, children, className }: { k: string; children: ReactNode; className?: string }) {
  const s = useSwap(k, children, () => 2 * tokenMs("--text-swap-dur"));
  return (<span className={cn("t-text-swap", className)}>
    {s.prevOn ? (<span key={"x" + s.n} className="is-exit" aria-hidden="true">{s.prev}</span>) : null}
    <span key={"v" + s.n} className={s.prevOn ? "is-enter" : undefined}>{children}</span>
  </span>);
}

/** transitions.dev icon swap (09): one slot, two glyphs — a new `k` cross-
 *  fades the painted glyph out (blur, scale down) as the new one comes in. */
export function IconSwap({ k, children, className }: { k: string; children: ReactNode; className?: string }) {
  const s = useSwap(k, children, () => tokenMs("--icon-swap-dur"));
  return (<span className={cn("t-icon-swap", className)}>
    {s.prevOn ? (<span key={"x" + s.n} className="t-icon is-out" aria-hidden="true">{s.prev}</span>) : null}
    <span key={"v" + s.n} className={cn("t-icon", s.prevOn && "is-in")}>{children}</span>
  </span>);
}

/** transitions.dev number pop-in (02): the digits of a count re-enter from
 *  below through a blur when it changes; the last two trail by the stagger.
 *  At rest the number is ONE text run (a screen reader says "12", never
 *  "1 2"); its digits split into their own boxes only while a pop plays.
 *  `pace`: a count on the frequent path (the default: Count, a lane's, the
 *  bulk bar's) lands within --duration-fast on --count-pop-*; a figure
 *  (Stat) plays 02's full --digit-* pop (PM loop D346, DESIGN § Motion rule 11). */
export function NumberPop({ value, className, pace = "count", ...aria }: { value: number | string; className?: string; pace?: "count" | "figure"; "aria-label"?: string }) {
  const text = String(value);
  // the last digit trails by two staggers: the swap lasts until it lands
  const s = useSwap(text, null, () => pace === "figure" ? tokenMs("--digit-dur") + 2 * tokenMs("--digit-stagger") : tokenMs("--count-pop-dur") + 2 * tokenMs("--count-pop-stagger"));
  const chars = text.split("");
  return (<span className={cn("t-digit-group", s.prevOn && "is-animating", className)} data-pace={pace === "figure" ? "figure" : undefined} key={s.n} {...aria}>
    {s.prevOn ? chars.map((ch, i) => (<span key={i} className="t-digit" data-stagger={i === chars.length - 2 ? 1 : i === chars.length - 1 && chars.length > 1 ? 2 : undefined}>{ch}</span>)) : text}
  </span>);
}

/** transitions.dev shimmer text (15): a highlight band sweeps one line. */
export function Shimmer({ text, className, on = true }: { text: string; className?: string; on?: boolean }) {
  return (<span className={cn(on && "t-shimmer", className)} data-text={on ? text : undefined}>{text}</span>);
}

/** transitions.dev success check (10): fade, rotate, bob and a stroke-drawn
 *  path — it plays as it mounts, so mount it at the done moment. */
export function SuccessCheck({ size = 16, className }: { size?: number; className?: string }) {
  return (<span className={cn("t-success-check", className)} data-state="in" aria-hidden="true">
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5l4.5 4.5L19 7" /></svg>
  </span>);
}

/** The keys of a live list that arrived after its first ready paint — the
 *  rows a feed animates in (texts reveal, banner stacking). The baseline is
 *  every key present once `ready` turns true; while `ready` is false (the
 *  feed is reading history: a replay, an older page) every key it holds
 *  joins the baseline, so history never animates, and neither does
 *  anything with motion off. A new `scope` (another feed, run or thread in
 *  the same component) starts a new baseline. `at` names the feed's live
 *  end: a new key on the other side of what the feed already held (an
 *  older page, an earlier run shown) is history too, and joins the
 *  baseline. A key already arriving keeps arriving through a stretch the
 *  feed is not ready (the run an ask started replays its history): its
 *  rise-in is never cut. */
export function useArrivals(keys: readonly string[], ready = true, scope = "", at: "tail" | "head" = "tail"): ReadonlySet<string> {
  const base = useRef<{ scope: string; seen: Set<string>; arrived: Set<string> } | null>(null);
  if (base.current && base.current.scope !== scope) base.current = null;
  if (!ready) {
    if (!base.current) return EMPTY;
    const { seen, arrived } = base.current;
    for (const k of keys) if (!arrived.has(k)) seen.add(k);
    return new Set(keys.filter((k) => arrived.has(k)));
  }
  if (base.current === null) base.current = { scope, seen: new Set(keys), arrived: new Set() };
  const { seen, arrived } = base.current;
  // the held edge on the live side: past it is new, before it is history
  // (GenesisTools) A row that arrived live is held too, though it sits in `arrived` and never in `seen`.
  const held = (k: string) => seen.has(k) || arrived.has(k);
  let edge = -1;
  if (at === "tail") { for (let i = keys.length - 1; i >= 0; i--) if (held(keys[i]!)) { edge = i; break; } }
  else { edge = keys.length; for (let i = 0; i < keys.length; i++) if (held(keys[i]!)) { edge = i; break; } }
  const off = motionOff();
  const out = new Set<string>();
  keys.forEach((k, i) => {
    if (arrived.has(k)) { out.add(k); return; }
    if (seen.has(k)) return;
    const live = at === "tail" ? i > edge : i < edge;
    if (!live || off) seen.add(k);
    else { out.add(k); arrived.add(k); }
  });
  return out;
}
const EMPTY: ReadonlySet<string> = new Set();

/** A row that arrived at a live feed's HEAD (useArrivals): it opens its own
 *  height — the rows under it step down — while its line rises in. The
 *  clip that lets the height open is dropped the moment the open ends, so
 *  the row's focus ring is never cut. Not an arrival: the row as is. Once
 *  a row has arrived it keeps its two wrappers when `on` turns false (the
 *  live row caught up by a page of the same entries), so React never
 *  swaps its subtree: what the person opened or focused inside stays. A
 *  feed's TAIL wears `t-arrive-tail` on the row itself instead. */
export function Arrive({ on, children }: { on: boolean; children: ReactNode }) {
  const arrived = useRef(on);
  if (on) arrived.current = true;
  if (!arrived.current) return (<>{children}</>);
  return (<div className={on ? "t-arrive" : undefined} onAnimationEnd={(e) => {
    if (e.target === e.currentTarget && e.animationName === "t-arrive-open") e.currentTarget.classList.remove("t-arrive");
  }}><div className={on ? "t-arrive-in" : undefined}>{children}</div></div>);
}

/** transitions.dev streaming text (30): wraps every word of `children` (a
 *  rendered tree — mdlite's, or plain text) in a span keyed by its place in
 *  the stream, so a word mounts ONCE and resolves through a soft cross-blur;
*  the words of one arriving chunk trail each other by the stream gap. Host
 *  elements and fragments (mdlite paints its text runs as fragments) are
 *  walked; a component's subtree is left whole. `still`: the words are
 *  history (a replay before its tail, a thread still settling) — a word
 *  first painted still stays still, so reaching the live tail moves none
 *  of them; only the words after it resolve in. */
export function StreamWords({ children, still = false }: { children: ReactNode; still?: boolean }) {
  const seen = useRef(0);
  // a word's trail is fixed the render it first appears in: re-timing a
  // running animation would jump it
  const trails = useRef(new Map<number, number>());
  const walk: Walk = { n: 0, from: seen.current, trails: trails.current, still };
  const out = wrapWords(children, walk);
  useLayoutEffect(() => { seen.current = Math.max(seen.current, walk.n); });
  return (<>{out}</>);
}

const MAX_TRAIL = 8;
/** A word's trail when it was first painted as history: it never resolves in. */
const STILL = -1;
interface Walk { n: number; from: number; trails: Map<number, number>; still: boolean }

function wrapWords(node: ReactNode, w: Walk): ReactNode {
  if (typeof node === "string") {
    return node.split(/(\s+)/).map((part) => {
      if (!part || /^\s+$/.test(part)) return part;
      const i = w.n++;
      let trail = w.trails.get(i);
      if (trail === undefined && i >= w.from) { trail = w.still ? STILL : Math.min(i - w.from, MAX_TRAIL); w.trails.set(i, trail); }
      return (<span key={"w" + i} className={trail === STILL ? "t-stream-w is-still" : "t-stream-w"} style={trail && trail > 0 ? ({ "--stream-i": trail } as React.CSSProperties) : undefined}>{part}</span>);
    });
  }
  if (Array.isArray(node)) return Children.map(node, (c) => wrapWords(c, w));
  if (isValidElement<{ children?: ReactNode }>(node) && (typeof node.type === "string" || node.type === Fragment) && node.props.children !== undefined) {
    return cloneElement(node, undefined, wrapWords(node.props.children, w));
  }
  return node;
}
