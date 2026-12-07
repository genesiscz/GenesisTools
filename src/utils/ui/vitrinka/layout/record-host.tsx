// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/layout/record-host.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// RecordHost (DESIGN.md § Interaction "Opening things: one stack, one zoom",
// § Measures (record), § Motion; unify Phase 1): the ONE frame a record
// stands in — a task, the sprint card, Eve's plan card, a queue's detail —
// in its three hosts, with the stack and their motion. Props only: what a
// record IS (its bar, its body, its facts) is the caller's; where and how it
// stands is this block's.
//
//   drawer   beside the work, at the person's width (`width`, the caller's
//            clamped preference; PANEL_DEFAULT_W 600), its --hairline edge
//            on the left; overlaid, it casts --shadow-card over the content;
//            `push`ed (a queue's detail, a docked drawer beside its plane)
//            it is the row's own flex item and casts nothing: the row gives
//            it its room at once, never a width tween. The grip on its edge
//            resizes it (`onResize`). On a phone it is the whole screen.
//   page     in place (its caller stands it over the plane it replaces):
//            the record's page — the bar on the gutter, the
//            column (--w-read) · 48 · the rail (L0, sticky), the rail
//            folding under the column when the frame is too narrow.
//   modal    over the whole shell: a fixed layer on <body> with the scrim,
//            a 1120 card 28 from the top and the bottom (90vw while `wide`),
//            the rail at `width` (RAIL_DEFAULT_W 284) behind its own grip.
//
// The stack (`stack`, oldest first, at most two shown): the cards under the
// live one peek out as 32px strips, a 16px step narrower each, dimmer the
// further back; a press on one pops back to it (`onPop(index)`), and so do
// Esc and a press on the scrim, one level (`onPop()`). The bar's ✕ is the
// caller's — `RecordHostClose` (or `useRecordHost().dismiss`) gives it the
// grammar's meaning: in the modal it takes the top card off like Esc, in a
// drawer or a page it closes the whole stack (`onClose`).
//
// Motion (only a change moves; reduced motion and press move nothing):
//   - `opened="hand"`: the drawer reveals (07 panel reveal: --panel-open-dur
//     from --panel-translate-x, cross-blurred by --panel-blur, on
//     --panel-ease, its content trailing by --duration-stagger); the modal
//     and its scrim scale and fade in (06: --modal-open-dur from
//     --modal-scale on --modal-ease). `opened="restore"` (a reload, Back, a
//     route crossing) is still.
//   - `open` false plays the close in reverse and quicker (07
//     --panel-close-dur; 06 --modal-close-dur to --modal-scale-close), then
//     renders nothing and calls `onExited`; unmounting instead is still. A
//     frame that holds the record after its caller dropped it (PageFrame's
//     queue, RM4) closes it the same way, through RecordPresenceContext.
//   - a hop (the stack grew) and a pop (it shrank): 32 banner stacking —
//     the live card rises in from --distance-base at --stack-scale while the
//     cards behind step back, on --stack-open / --stack-ease; a pop brings
//     the card forward from where its strip stood.
//   - `stepKey` (a walk or a settle changed the subject): the body
//     cross-fades in place (04, opacity only, on --duration-quick), and the
//     CardBar swaps its key, title and glyph (it reads the step through
//     `useRecordHost`). A change that also hopped or popped the stack moves
//     once, on the stack's motion, never twice. The step is the kit's ONE
//     04 hook (core/step `useStep`, P23-M4), the docs reader's and the Eve
//     page's too; it plays only between two subjects (a first key is a
//     first paint).
//   - `still` (the change came by Back, Forward or a reload): the host takes
//     the new subject and stack as they are, nothing replays (RM9).
//
// Its own parts: the rail is a named region (`railLabel`); a card that
// fills the record to its edges (a ref card, a whole board) asks for
// `bleed` (no column inset, the column the body's full height); the card
// passes `data-*` through (a host's hooks); the modal's layer is
// `.kit-record-layer`. The record's title is its heading (`RecordTitle`,
// RG5, D351): the h1 on the record's page, the h2 in a drawer or a modal,
// and a Section under it steps one level down (HeadingDepth 0 on the page,
// 1 elsewhere: h2 · h3 on the page, h3 · h4 in a drawer or modal). Its body
// owns the rhythm (`RecordFlow`, RG7): parts 32 apart, the title's lede or
// strip 24 under it.
//
// The host is ONE portal container for its whole life, parked after an
// anchor for the drawer and the page (display: contents) and lifted onto
// <body> for the modal, so switching modes keeps the body mounted (its
// drafts, its tab). The card forwards its ref (a focus trap, the morph);
// focus policy stays the caller's. First paint: no picker, cmdk or Radix
// root here — the kit IconButton (RecordHostClose) is already on the graph.
import { createContext, forwardRef, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type CSSProperties, type ForwardedRef, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "../core/cn";
import { HeadingDepth } from "../core/heading";
import { cameBy } from "../core/came-by";
import { motionOff, replay, tokenMs } from "../core/motion";
import { STEP_CLASS, useStep } from "../core/step";
import { IconButton } from "../atoms/button";
import { Close } from "../atoms/icons";
import { RecordPresenceContext } from "./record-presence";

export type RecordHostMode = "drawer" | "page" | "modal";

/** One card under the live one: its identity and its strip's content (the
 *  type glyph, the key, the title), "Back to" said for it. */
export interface RecordHostCard {
  id: string;
  strip: ReactNode;
}

export interface RecordHostProps {
  mode: RecordHostMode;
  /** The record's name: the drawer's region, the modal's dialog, the page's
   *  region ("Task · Fix the login redirect"). */
  label: string;
  /** The drawer beside a list (a queue's detail): a flex sibling, no overlay
   *  shadow. */
  push?: boolean;
  /** The drawer's width, or the modal rail's (px) — the caller's clamped
   *  preference (pm/state/panel-geometry.ts keeps the clamps). */
  width?: number;
  /** The width's bounds: the grip's Home / End and its aria-value range. */
  widthBounds?: { min: number; max: number };
  /** The grip (drawer edge, modal rail edge): the raw width as the hand
   *  drags (`done` false), then once on release or a key step (`done`). */
  onResize?: (width: number, done: boolean) => void;
  /** The cards under the live one, oldest first; at most two show. */
  stack?: readonly RecordHostCard[];
  /** How it came: a hand opened it (it reveals) or a restore put it back
   *  (a reload, Back, a route crossing: still). Default: the kit's one
   *  reading of the change's cause (core/came-by `cameBy`, P21-M7). */
  opened?: "hand" | "restore";
  /** false plays the close, then renders nothing (default true). */
  open?: boolean;
  /** A record under a different host stays mounted but does not paint or receive input. */
  covered?: boolean;
  /** The close has played (after `open` went false). */
  onExited?: () => void;
  /** A walk or a settle changed the subject: the body cross-fades. */
  stepKey?: string;
  /** The change's cause was a history replay or a restore (Back, Forward,
   *  a reload): the host commits the new subject and stack still — no step,
   *  hop or pop, and the CardBar's swap does not advance (RM9). Default:
   *  `cameBy() === "restore"`, read at each render (P21-M7). */
  still?: boolean;
  /** Back one level (Esc, the scrim) — or, with an index, back to
   *  `stack[index]` (a press on its strip): the levels above it come off. */
  onPop: (to?: number) => void;
  /** Close the whole stack (the drawer's and the page's ✕). */
  onClose: () => void;
  /** The record's band: `<CardBar/>`. */
  bar: ReactNode;
  /** The record's facts beside the body (page, modal); a drawer flows them
   *  after the body. */
  rail?: ReactNode;
  /** The rail's name: its complementary region ("Task information"). */
  railLabel?: string;
  /** The live card fills the record to its edges (a ref card, a whole
   *  board): no column inset, the column the body's full height. */
  bleed?: boolean;
  /** The live card frames a whole board: the modal stands 90vw. */
  wide?: boolean;
  /** The body scroller's `data-route-scroll` (scroll restoration). */
  scrollKey?: string;
  /** Keys before the host's own: Esc pops unless this prevents it. */
  onKeyDown?: (e: ReactKeyboardEvent<HTMLElement>) => void;
  className?: string;
  "data-e2e"?: string;
  /** Any other `data-*` lands on the card (a host's hooks). */
  [data: `data-${string}`]: string | undefined;
  children: ReactNode;
}

/** What a record's controls need of their host: the ✕'s meaning, and the
 *  step the bar swaps by. */
export interface RecordHostApi {
  mode: RecordHostMode;
  pop: (to?: number) => void;
  close: () => void;
  /** The bar's ✕: pop in the modal, close in a drawer or a page. */
  dismiss: () => void;
  /** The bar's swap key: it advances on a walk or a settle (`stepKey`
   *  changed, the stack did not hop or pop), so the bar's key, title and
   *  glyph swap in place (04 / 09); a hop or a pop keeps it (the card
   *  itself moves). Undefined without a `stepKey`. */
  step?: string;
}

const RecordHostContext = createContext<RecordHostApi | null>(null);

/** The record host around the caller, or null outside one. */
export function useRecordHost(): RecordHostApi | null {
  return useContext(RecordHostContext);
}

/** The bar's ✕ (CardBar `close`): a 28 IconButton that dismisses the top
 *  card — pop in the modal, close in a drawer or a page. */
export function RecordHostClose({ label = "Close" }: { label?: string }) {
  const host = useRecordHost();
  return <IconButton size="sm" className="shrink-0" aria-label={label} icon={<Close size={16} />} onClick={host?.dismiss} disabled={!host} />;
}

/** The record's title as its heading (RG5, D351): the h1 on the record's
 *  own page, the h2 in a drawer or a modal (and outside a host). ONE element
 *  in every mode — `role="heading"` at the host's level — so a mode switch
 *  never remounts what it holds (task-detail's title field, its caret, its
 *  measured height). The task title face; a field inside it (a textarea is
 *  phrasing content) keeps its own name ("Title") and paints its own face.
 *  Its ref is the heading (a scroll watch reads it); `tabIndex={-1}` lets a
 *  host move the focus to it by script, never a tab stop. */
export const RecordTitle = forwardRef<HTMLDivElement, { id?: string; className?: string; tabIndex?: number; children: ReactNode; "data-e2e"?: string }>(function RecordTitle(
  { id, className, tabIndex, children, "data-e2e": e2e },
  ref,
) {
  const level = useRecordHost()?.mode === "page" ? 1 : 2;
  return (
    <div ref={ref} role="heading" aria-level={level} id={id} tabIndex={tabIndex} data-e2e={e2e}
      className={cn("kit-record-title m-0 min-w-0 [font:var(--t-task)] tracking-[var(--t-task-track)] text-vk-foreground text-pretty", className)}>
      {children}
    </div>
  );
});

/** The record's column flow (RG7; DESIGN.md § Vertical rhythm): the host's
 *  rhythm, so no card spaces its own parts — they stand 32 apart, the one
 *  under a `RecordTitle` (its lede or strip) 24 under it, and a kit Section
 *  in it drops its block-flow margin. `data-*` and `aria-*` pass through. */
export function RecordFlow({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return <div className={cn("kit-record-flow", className)} {...props} />;
}

const NO_STACK: readonly RecordHostCard[] = [];
/** The under-cards a modal shows at most. */
const STACK_MAX = 2;
/** A keyboard step of the grip. */
const GRIP_STEP = 16;
/** What a pressed scrim or Esc must leave alone: a layer the card opened. */
const LAYER = "[data-radix-popper-content-wrapper], [role=dialog], [role=menu], [role=listbox], dialog";

/** The grip on the drawer's edge or the modal rail's: pointer capture, the
 *  raw width live while dragging, ← widens and → narrows by a step. */
function Grip({ label, width, bounds, onResize, onResizing }: { label: string; width: number; bounds?: { min: number; max: number }; onResize: (w: number, done: boolean) => void; onResizing: (on: boolean) => void }) {
  const drag = useRef<{ x: number; w: number; raw: number } | null>(null);
  const end = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    onResizing(false);
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    onResize(d.raw, true);
  };
  return (
    <div
      className="kit-record-grip"
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={bounds?.min}
      aria-valuemax={bounds?.max}
      tabIndex={0}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, w: width, raw: width };
        onResizing(true);
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        d.raw = d.w + (d.x - e.clientX);
        onResize(d.raw, false);
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onKeyDown={(e) => {
        const next = e.key === "ArrowLeft" ? width + GRIP_STEP : e.key === "ArrowRight" ? width - GRIP_STEP
          : e.key === "Home" && bounds ? bounds.max : e.key === "End" && bounds ? bounds.min : null;
        if (next === null) return;
        e.preventDefault();
        onResize(next, true);
      }}
    />
  );
}

export const RecordHost = forwardRef(function RecordHost(
  { mode, label, push = false, width, widthBounds, onResize, stack = NO_STACK, opened: given, open: asked = true, covered = false, onExited: exited, stepKey, still: stillGiven, onPop, onClose, bar, rail, railLabel, bleed = false, wide = false, scrollKey, onKeyDown, className, "data-e2e": e2e, children, ...data }: RecordHostProps,
  ref: ForwardedRef<HTMLElement>,
) {
  const modal = mode === "modal";
  // A frame holding the record after its caller let it go (PageFrame's
  // queue, RM4) says it is closing: the close plays, then the frame lets go.
  const presence = useContext(RecordPresenceContext);
  const open = asked && (presence?.open ?? true);
  // One cause for every host (P21-M7): a caller that says nothing takes the
  // kit's reading of how the change came.
  const cause = cameBy();
  const opened = given ?? cause;
  const still = stillGiven ?? cause === "restore";
  const onExited = () => { exited?.(); presence?.onExited?.(); };
  const card = useRef<HTMLElement | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const under = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const [host] = useState(() => (typeof document === "undefined" ? null : document.createElement("div")));
  const [present, setPresent] = useState(open);
  const [entering, setEntering] = useState(() => open && opened === "hand" && !motionOff());
  const [leaving, setLeaving] = useState(false);
  const [resizing, setResizing] = useState(false);
  // The exit plays on what the record showed last while open.
  const shown = useRef({ bar, rail, children, stack });
  if (open) shown.current = { bar, rail, children, stack };
  const view = shown.current;

  // The portal host: after the anchor for the drawer and the page, the
  // fixed layer on <body> for the modal. Moving a subtree blurs its focused
  // element, so the focus is put back after each move.
  useLayoutEffect(() => {
    if (!host) return;
    if (!present) { host.remove(); return; }
    const parent = modal ? document.body : anchor.current?.parentElement;
    if (!parent) return;
    host.className = covered ? "hidden" : modal ? cn("kit-record-layer", wide && "is-wide") : "contents";
    if (host.parentElement === parent && (modal || host.previousSibling === anchor.current)) return;
    const focused = document.activeElement;
    if (modal) parent.appendChild(host);
    else parent.insertBefore(host, anchor.current?.nextSibling ?? null);
    if (focused instanceof HTMLElement && host.contains(focused) && document.activeElement !== focused) focused.focus({ preventScroll: true });
  }, [host, present, modal, wide, covered]);
  useEffect(() => () => host?.remove(), [host]);

  // Open and close. A reopen during the close cancels it; a reopen after it
  // reveals again when a hand asked.
  const wasPresent = useRef(present);
  wasPresent.current = present;
  useLayoutEffect(() => {
    if (open) {
      if (!wasPresent.current) setEntering(opened === "hand" && !motionOff());
      setPresent(true);
      setLeaving(false);
      return undefined;
    }
    if (!wasPresent.current) return undefined;
    const done = () => { setPresent(false); setLeaving(false); onExited?.(); };
    // A page leaves at once (leaving it is a crossing or the morph's); so
    // does a close a history replay asked for (Back, Forward: P22-M1), the
    // twin of the still reopen.
    if (motionOff() || mode === "page" || still) { done(); return undefined; }
    setLeaving(true);
    const t = window.setTimeout(done, tokenMs(modal ? "--modal-close-dur" : mode === "drawer" ? "--panel-close-dur" : "--duration-quick"));
    return () => window.clearTimeout(t);
    // `opened`, `still`, `mode` and `onExited` are read at the change, never tracked.
  }, [open]);
  // The reveal runs once: its stamp leaves when it has played, so a mode
  // switch (which moves the host and renames the keyframes) never replays it.
  useEffect(() => {
    if (!entering) return undefined;
    const t = window.setTimeout(() => setEntering(false), tokenMs(modal ? "--modal-open-dur" : "--panel-open-dur") + tokenMs("--duration-stagger"));
    return () => window.clearTimeout(t);
  }, [entering, modal]);

  // What changed since the last commit, read in the render so the bar's
  // swap key (the context) and the motion below agree. 32 banner stacking:
  // a hop or a pop moves the cards; any other change of the stack (a fresh
  // open, a walk) reads the next card still. A drawer shows no stack: its
  // next card takes the panel's place, so a hop there is a step. 04 in
  // place: a new subject (`stepKey`) that did not hop or pop cross-fades
  // the body and swaps the bar's words; a hop with a new subject moves the
  // card once, never its body on top (M1).
  const ids = view.stack.map((c) => c.id);
  const sig = ids.join("\n");
  const committed = useRef<{ ids: readonly string[] | null; swap: number }>({ ids: null, swap: 0 });
  const was = committed.current.ids;
  const hop = !still && !!was && mode !== "drawer" && ids.length > was.length && was.every((id, i) => ids[i] === id);
  const pop = !still && !!was && mode !== "drawer" && ids.length < was.length && ids.every((id, i) => was[i] === id);
  const stepped = useStep(body, stepKey, { still: still || !open || hop || pop });
  const swap = committed.current.swap + (stepped ? 1 : 0);
  // A pop runs its geometry on the quicker --stack-close too (RM10): the
  // card and the strips carry `data-popping` from the commit that pops
  // until the pop keyframe has played, so their top, left and right tween
  // on the pop's own clock.
  const [popPlaying, setPopPlaying] = useState(false);
  const popping = pop || popPlaying;
  useLayoutEffect(() => {
    committed.current = { ids, swap };
    const el = card.current;
    if (hop && el) {
      replay(el, "is-hop");
      replay(under.current?.lastElementChild ?? null, "is-arriving");
    } else if (pop && el) {
      replay(el, "is-pop");
    }
    setPopPlaying(pop && !!el && !motionOff());
    // The signature stands for the ids.
  }, [sig, stepKey]);

  // Nothing is sliced under the bar: the body's top fades once scrolled.
  useEffect(() => {
    const el = body.current;
    if (!present || !el) return undefined;
    const mark = () => { el.toggleAttribute("data-scrolled", el.scrollTop > 0); };
    mark();
    el.addEventListener("scroll", mark, { passive: true });
    return () => el.removeEventListener("scroll", mark);
  }, [present, mode]);

  const api: RecordHostApi = { mode, pop: onPop, close: onClose, dismiss: modal ? () => onPop() : onClose, step: stepKey === undefined ? undefined : String(swap) };
  const setCard = useCallback((el: HTMLElement | null) => {
    card.current = el;
    if (typeof ref === "function") ref(el);
    else if (ref) ref.current = el;
  }, [ref]);

  if (!present || !host) return <span ref={anchor} hidden data-record-anchor="" />;

  const depth = Math.min(view.stack.length, STACK_MAX);
  const strips = view.stack.slice(-STACK_MAX);
  const base = view.stack.length - strips.length;
  const state = { "data-entering": entering || undefined, "data-leaving": leaving || undefined };
  const popState = { "data-popping": (popping && modal) || undefined };
  const sized = width !== undefined ? ({ "--kit-record-w": `${width}px` } as CSSProperties) : undefined;
  const grip = onResize && width !== undefined
    ? <Grip label={modal ? "Resize rail" : "Resize panel"} width={width} bounds={widthBounds} onResize={onResize} onResizing={setResizing} />
    : null;

  const keyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    onKeyDown?.(e);
    if (e.defaultPrevented || e.key !== "Escape") return;
    if (e.target instanceof HTMLElement) {
      // A layer the card opened is portalled, yet its keys bubble here
      // through React: its Esc is its own; so is an open layer's trigger's.
      const layer = e.target.closest(LAYER);
      if (layer && layer !== card.current) return;
      if (e.target.closest("[aria-haspopup][aria-expanded=true]")) return;
      // The first Esc in a field only leaves it; the next one pops.
      if (e.target.matches("input, textarea, select, [contenteditable=true]")) {
        e.stopPropagation();
        e.target.blur();
        card.current?.focus({ preventScroll: true });
        return;
      }
    }
    e.stopPropagation();
    onPop();
  };

  const strip = depth ? (
    <div ref={under} className="kit-record-stack" data-depth={depth} style={{ "--kit-record-depth": depth } as CSSProperties} {...state} {...popState}>
      {strips.map((c, i) => (
        <button key={c.id} type="button" className="kit-record-under" data-level={depth - i} style={{ "--kit-record-level": depth - i } as CSSProperties} onClick={() => onPop(base + i)}
          onAnimationEnd={(e) => { if (e.target === e.currentTarget) e.currentTarget.classList.remove("is-arriving"); }}>
          <span className="kit-record-strip"><span className="sr-only">Back to </span>{c.strip}</span>
        </button>
      ))}
    </div>
  ) : null;

  const live = (
      <section
        ref={setCard}
        tabIndex={-1}
        role={modal ? "dialog" : mode === "page" ? "region" : "complementary"}
        aria-modal={modal || undefined}
        aria-label={label}
        className={cn("kit-record", className)}
        // the grammar lint's record host: its task-title is the heading
        data-anatomy="record"
        data-record-host=""
        data-mode={mode}
        data-push={(mode === "drawer" && push) || undefined}
        data-rail={view.rail !== undefined && view.rail !== null && view.rail !== false ? "" : undefined}
        data-depth={depth || undefined}
        data-resizing={resizing || undefined}
        {...state}
        data-bleed={bleed || undefined}
        {...popState}
        // the width var on the card in the drawer AND the modal: the modal's
        // body grid sizes its rail track by it (B1.1)
        style={{ ...(mode !== "page" ? sized : undefined), "--kit-record-depth": depth } as CSSProperties}
        {...data}
        data-e2e={e2e}
        onKeyDown={keyDown}
        onAnimationEnd={(e) => { if (e.target !== e.currentTarget) return; e.currentTarget.classList.remove("is-hop", "is-pop"); setPopPlaying(false); }}
      >
        {view.bar}
        <div
          ref={body}
          className="kit-record-body kit-fade-top"
          data-route-scroll={scrollKey}
          onAnimationEnd={(e) => { if (e.target === e.currentTarget) e.currentTarget.classList.remove(STEP_CLASS); }}
        >
          <div className="kit-record-main" data-region="column">{view.children}</div>
          {view.rail !== undefined && view.rail !== null && view.rail !== false ? (
            <aside className="kit-record-rail" aria-label={railLabel}>
              <div className="kit-record-rail-body" data-region="rail">{view.rail}</div>
              {modal ? grip : null}
            </aside>
          ) : null}
        </div>
        {mode === "drawer" ? grip : null}
      </section>
  );

  // ONE tree shape in every mode (the scrim and the strips are nulls where
  // they do not show), so a mode switch never remounts the card's body.
  const content = (
    <RecordHostContext.Provider value={api}>
      {/* a record inside this one reads its own props */}
      <RecordPresenceContext.Provider value={null}>
      {modal ? (
        <div
          className="kit-record-scrim"
          aria-hidden="true"
          {...state}
          // A press while a layer opened from the card is up (a picker, the
          // ⋯ menu) only dismisses that layer, as Esc would: decided at
          // pointerdown (by the click the layer is gone).
          onPointerDown={(e) => { e.currentTarget.toggleAttribute("data-dismisses-layer", !!card.current?.querySelector("[aria-haspopup][aria-expanded=true]")); }}
          onClick={(e) => { if (!e.currentTarget.hasAttribute("data-dismisses-layer")) onPop(); }}
        />
      ) : null}
      {/* The page's own box (its stack peeks out above it, the card one
          strip lower per under-card); no box for the drawer and the modal. */}
      <div className={mode === "page" ? "kit-record-page" : "contents"} style={mode === "page" ? ({ "--kit-record-depth": depth } as CSSProperties) : undefined}>
        {modal || mode === "page" ? strip : null}
        {/* the record's title is the page's h1 or the drawer's and the
            modal's h2: its sections head one level lower */}
        <HeadingDepth.Provider value={mode === "page" ? 0 : 1}>{live}</HeadingDepth.Provider>
      </div>
      </RecordPresenceContext.Provider>
    </RecordHostContext.Provider>
  );

  return (
    <>
      <span ref={anchor} hidden data-record-anchor="" />
      {createPortal(content, host)}
    </>
  );
});
