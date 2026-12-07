// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/layout/fold.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Fold (DESIGN.md § Sections and groups "Folds", § Motion "fold"; transitions
// .dev 21-accordion): every chevron that turns has a body that unfolds. The
// body grows on a grid-rows track (0fr ↔ 1fr, no height measured) while its
// inner layer cross-fades through --blur-small, opening on --acc-expand and
// closing on --acc-collapse (the snippet's asymmetry: each state's rule
// carries its own clock), the chevron turning on --acc-chevron beside it.
// The clip that lets the track close is dropped once the body has settled
// open, so a row's hover bleed and a focus ring are never cut; a settled body
// holds no filter (no stacking context, no fixed-position containing block).
// First paint, reduced motion and press mode land the end state at once.
//
//   FoldBody  the unfolding body alone, for a host that owns its head (a
//             Section's kicker line, a Summary's fold at its end). `keep`
//             keeps a closed body mounted but inert; by default it unmounts
//             once it has collapsed, so a folded list costs nothing.
//   Fold      a quiet head (the chevron in the 20 lead box, the words at
//             --x-lead) over a FoldBody that stays mounted (`keep`).
//   FoldRow   the done fold inside a list ("2 done · 2 this week"): ONE row,
//             the chevron in the lead box, the words at +28; `event` is the
//             stream's line, the chevron in the 28 people column, words +40.
//             `windowed`: a virtualised list's fold, whose rows are its row
//             box's next siblings — a press that opens it rises the first
//             eight it reveals (row-motion `revealAfter`; PM loop D351).
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "../core/cn";
import { FOCUS_RING } from "../core/focus";
import { motionOff, scrollMotion, token, tokenMs } from "../core/motion";
import { revealAfter } from "../core/row-motion";
import { QUIET_VERB } from "../core/control-variants";
import { Count } from "../atoms/count";
import { FoldChevron } from "../atoms/fold-chevron";

export interface FoldBodyProps {
  open: boolean;
  children: ReactNode;
  /** Keep the closed body mounted (inert: out of the tab order and the
   *  accessibility tree), so its controls keep their state. Default: it
   *  unmounts once it has collapsed. */
  keep?: boolean;
  /** A hand opens it (a strip's note, a strip in the record's heading):
   *  while it grows, its scroller holds still instead of anchoring the
   *  content under it (so it never grows its own head out of view), and
   *  it is brought into view as it opens and once more when it has
   *  landed (P24-M1). Only a change of `open` reveals; first paint never. */
  reveal?: boolean;
  /** Mounted open, it still grows from its origin (a slot's next content
   *  arriving after the slot's first paint: FoldSwap). Default: a body
   *  mounted open stands still. */
  appear?: boolean;
  /** Show or hide a large body immediately. */
  still?: boolean;
  id?: string;
  className?: string;
}

/** The unfolding body (21): `open` drives it; only a change of `open`
 *  moves it. */
export function FoldBody({ open, children, keep = false, reveal = false, appear = false, still = false, id, className }: FoldBodyProps) {
  if (still && !keep) return open ? <div id={id} className={className}>{children}</div> : null;
  return <AnimatedFoldBody {...{ open, children, keep, reveal, appear, id, className }} />;
}

function AnimatedFoldBody({ open, children, keep, reveal, appear, id, className }: FoldBodyProps) {
  // shown: mounted · wide: the 1fr track · settled: open and done (no clip)
  const [shown, setShown] = useState(open || keep);
  const [wide, setWide] = useState(() => open && (!appear || motionOff()));
  const [settled, setSettled] = useState(() => open && (!appear || motionOff()));
  const [revealing, setRevealing] = useState(false);
  const [was, setWas] = useState(open);
  const ref = useRef<HTMLDivElement>(null);
  if (open !== was) {
    setWas(open);
    const off = motionOff();
    if (reveal) setRevealing(open);
    if (open) { setShown(true); setWide(off); setSettled(off); }
    else { setWide(false); setSettled(false); if (off && !keep) setShown(false); }
  }
  // Mounted (or held) at 0fr: let the browser read the closed track, then
  // open it, so the track tweens instead of landing.
  useLayoutEffect(() => {
    if (!open || wide) return;
    void ref.current?.offsetHeight;
    setWide(true);
  }, [open, wide]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!revealing || !el) return;
    const scroller = scrollerOf(el);
    const held = scroller?.style.overflowAnchor ?? "";
    if (scroller) scroller.style.overflowAnchor = "none";
    el.scrollIntoView({ block: "nearest" });
    const t = window.setTimeout(() => {
      if (scroller) scroller.style.overflowAnchor = held;
      el.scrollIntoView({ block: "nearest", behavior: scrollMotion() });
      setRevealing(false);
    }, motionOff() ? 0 : tokenMs("--acc-expand"));
    return () => {
      window.clearTimeout(t);
      if (scroller) scroller.style.overflowAnchor = held;
    };
  }, [revealing]);
  useEffect(() => {
    if (open && wide && !settled) {
      const t = window.setTimeout(() => setSettled(true), tokenMs("--acc-expand"));
      return () => window.clearTimeout(t);
    }
    if (!open && shown && !keep) {
      const t = window.setTimeout(() => setShown(false), tokenMs("--acc-collapse"));
      return () => window.clearTimeout(t);
    }
    return undefined;
  }, [open, wide, settled, shown, keep]);
  if (!shown && !keep) return null;
  return (
    <div ref={ref} id={id} inert={!open || undefined} className={cn("kit-fold-body", className)} data-open={wide || undefined} data-settled={settled || undefined}>
      <div className="kit-fold-inner">{children}</div>
    </div>
  );
}

export interface FoldSwapProps {
  /** Which content the slot shows now; null shows nothing. */
  k: string | null;
  /** The content for `k` (painted live while it is the slot's). */
  children: ReactNode;
  /** Each body's class (a host's gap paid back: "-mt-6"). */
  className?: string;
  /** Each content's wrapper class ("min-w-0 pt-6"); a content that paints
   *  nothing takes no room. */
  innerClassName?: string;
}

/** ONE slot that shows one of several things at a time (a record heading's
 *  strip: a plan's lifecycle, a draft, a retest, where it stands; P23-M3;
 *  a For you card's one event ↔ all its events): a change of `k` cross-fades
 *  the two contents through --blur-small in ONE grid cell — the last folding
 *  away on --acc-collapse, still painting what it held (and mounted, so a
 *  note in it keeps its state), the next arriving on --acc-expand — while
 *  the slot's own height tweens from the one to the other (P25-M5): words
 *  and items keep their place, never shown twice one above the other. The
 *  slot's first paint stands still, and reduced motion lands at once; a host
 *  that steps to another subject keys the slot by it. */
export function FoldSwap({ k, children, className, innerClassName }: FoldSwapProps) {
  const held = useRef(new Map<string, ReactNode>());
  if (k !== null) held.current.set(k, children);
  const [items, setItems] = useState<readonly { k: string; open: boolean; appear: boolean }[]>(() => (k === null ? [] : [{ k, open: true, appear: false }]));
  const [was, setWas] = useState(k);
  if (k !== was) {
    setWas(k);
    setItems((prev) => [...prev.filter((e) => e.k !== k).map((e) => ({ ...e, open: false })), ...(k === null ? [] : [{ k, open: true, appear: true }])]);
  }
  // A folded content leaves once its fold has collapsed.
  const folding = items.some((e) => !e.open);
  useEffect(() => {
    if (!folding) return;
    const t = window.setTimeout(() => {
      setItems((prev) => {
        const kept = prev.filter((e) => e.open);
        for (const e of prev) if (!e.open) held.current.delete(e.k);
        return kept;
      });
    }, motionOff() ? 0 : tokenMs("--acc-collapse"));
    return () => window.clearTimeout(t);
  }, [folding, items]);
  // The slot's height tweens from where the last commit left it (mid-tween,
  // the height on screen) to the new content's, its block axis clipped
  // while it runs.
  const cell = useRef<HTMLDivElement>(null);
  const lastHeight = useRef<number | null>(null);
  const tween = useRef<Animation | null>(null);
  useLayoutEffect(() => {
    const el = cell.current;
    const start = lastHeight.current;
    if (start === null || !el || motionOff() || typeof el.animate !== "function") return;
    const end = el.getBoundingClientRect().height;
    if (Math.abs(end - start) < 1) return;
    tween.current?.cancel();
    el.style.overflowY = "clip";
    const anim = el.animate([{ height: `${start}px` }, { height: `${end}px` }], { duration: tokenMs(end > start ? "--acc-expand" : "--acc-collapse"), easing: token("--acc-ease") });
    tween.current = anim;
    const done = () => {
      if (tween.current !== anim) return;
      tween.current = null;
      el.style.removeProperty("overflow-y");
    };
    anim.addEventListener("finish", done);
    anim.addEventListener("cancel", done);
    // Only a change of content tweens; the first paint stands still.
  }, [was]); // eslint-disable-line react-hooks/exhaustive-deps -- keyed by the content, never by a re-render
  useLayoutEffect(() => { lastHeight.current = cell.current ? cell.current.getBoundingClientRect().height : 0; });
  if (!items.length) return null;
  return (
    <div ref={cell} className={cn("kit-fold-swap-cell", className)}>
      {items.map((e) => (
        <div key={e.k} className={cn("kit-fold-swap", innerClassName)} data-appear={(e.open && e.appear) || undefined} data-leaving={!e.open || undefined} aria-hidden={!e.open || undefined} inert={!e.open || undefined}>
          {held.current.get(e.k)}
        </div>
      ))}
    </div>
  );
}

export interface FoldProps {
  /** The header's content: a label, a kicker. */
  head: ReactNode;
  /** The head's count (kit Count, after the words, no separator: a fold
   *  head is a control, D346) — never concatenated into `head`. */
  count?: number | string;
  children: ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Trailing header actions (a "+" for the group), outside the toggle. */
  actions?: ReactNode;
  className?: string;
}

export function Fold({ head, count, children, open, defaultOpen = true, onOpenChange, actions, className }: FoldProps) {
  const [own, setOwn] = useState(defaultOpen);
  const isOpen = open ?? own;
  const body = useId();
  const toggle = () => {
    const next = !isOpen;
    if (open === undefined) setOwn(next);
    onOpenChange?.(next);
  };
  return (
    <section className={cn("kit-fold group/fold", className)} data-open={isOpen || undefined}>
      <div className="kit-fold-head flex h-[var(--row-group)] items-center gap-2">
        <button
          type="button"
          aria-expanded={isOpen}
          aria-controls={body}
          onClick={toggle}
          className={cn("flex min-w-0 flex-1 cursor-pointer items-center gap-2 self-stretch rounded-[var(--r-check)] border-0 bg-transparent p-0 text-left [font:var(--t-meta)] font-medium text-vk-muted-foreground hover:text-vk-foreground", FOCUS_RING)}
        >
          <span aria-hidden="true" className="flex w-[var(--row-col-type)] shrink-0 items-center"><FoldChevron open={isOpen} /></span>
          <span className="flex min-w-0 items-center gap-2 truncate">{head}</span>
          {count !== undefined && count !== "" ? <Count n={count} /> : null}
        </button>
        {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
      </div>
      <FoldBody open={isOpen} keep id={body}>{children}</FoldBody>
    </section>
  );
}

export interface FoldRowProps {
  open: boolean;
  onToggle: () => void;
  /** The words: "2 done · 2 this week", "Show every task". */
  children: ReactNode;
  /** A count after the words (Count, the key voice). */
  count?: number | string;
  /** edge (default): the chevron in the 20 lead box, the words at +28 — on
   *  the ground, inside an item list and inside a keyed list alike · event:
   *  inside a card or a stream, ONE line on the --row-prop-pitch step with
   *  no rule and no hover bleed, the chevron in the 28 people column and
   *  the words at +40 · child (C1.9): an item's children's fold — ONE
   *  line on the same step, no rule, no bleed, its words on the children's
   *  x (the title's) with the chevron hung --x-lead before them, in the
   *  parent's lead box. */
  lead?: "edge" | "event" | "child";
  /** The fold stands in a windowed list (a virtualiser places its rows):
   *  this FoldRow is its row box's one content, and the rows it reveals
   *  are that box's next siblings. Opened by a press, the first eight rows
   *  it reveals rise on the row-insert clock and the rest stand still (PM
   *  loop D351, convergence RM16: rule 6 over rule 5's windowed rows). */
  windowed?: boolean;
  /** What it unfolds (P24-M3): rendered under the row in a FoldBody, so a
   *  turning chevron never ships without its unfolding body. A windowed
   *  fold's rows are its box's siblings instead (no body). */
  body?: ReactNode;
  /** The toggle's accessible name where its words alone do not say what
   *  it folds (a conversation's, naming its item). */
  "aria-label"?: string;
  "data-e2e"?: string;
}

/** A done fold inside a list: ONE --row-list row on the rows' hairline with
 *  their 8px hover bleed, the quiet verb's face, aria-expanded. */
export function FoldRow({ open, onToggle, children, count, lead: kind = "edge", windowed = false, body, "aria-label": label, "data-e2e": e2e }: FoldRowProps) {
  const event = kind === "event";
  const child = kind === "child";
  const root = useRef<HTMLDivElement>(null);
  const disarm = useRef<(() => void) | null>(null);
  // RM16: the press that opens a windowed fold arms the reveal before its
  // commit, so the rows it lands are told from the rows already there; a
  // close, or leaving, disarms it.
  const press = () => {
    disarm.current?.();
    disarm.current = windowed && !open ? revealAfter(root.current?.parentElement ?? null) : null;
    onToggle();
  };
  useEffect(() => { if (!open) { disarm.current?.(); disarm.current = null; } }, [open]);
  useEffect(() => () => disarm.current?.(), []);
  const row = (
    <div ref={root} className={cn("kit-fold-row flex min-w-0 items-center", event || child ? "is-inset m-0 min-h-[var(--row-prop-pitch)]" : "kit-row kit-rule relative -mx-2 min-h-[var(--row-list)] px-2")}>
      <button type="button" aria-expanded={open} aria-label={label} onClick={press} data-e2e={e2e}
        className={cn(QUIET_VERB, "flex min-w-0 flex-1 self-stretch", event ? "gap-3" : "gap-2", child && "-ml-[var(--x-lead)]")}>
        <span aria-hidden="true" className={cn("flex shrink-0 items-center", event ? "w-7 justify-center" : "w-[var(--row-col-type)]")}><FoldChevron open={open} /></span>
        <span className="min-w-0 truncate">{children}</span>
        {count !== undefined && count !== "" ? <Count n={count} /> : null}
      </button>
    </div>
  );
  return body === undefined ? row : <>{row}<FoldBody open={open}>{body}</FoldBody></>;
}

/** The nearest ancestor that scrolls vertically (the record's body, the
 *  page's scroller), else the document's. */
function scrollerOf(el: Element): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (/(auto|scroll|overlay)/.test(getComputedStyle(p).overflowY)) return p;
  }
  return document.scrollingElement instanceof HTMLElement ? document.scrollingElement : null;
}
