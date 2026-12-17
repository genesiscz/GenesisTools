// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/atoms/tooltip.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// shadcn Tooltip on radix: the quiet pill. Timing and geometry are the ONE
// contract in ui/core/tooltip.ts, shared with the document layer that
// paints every chrome `.tipd` (ui/dom/tooltip.ts): the delay follows the
// user's `tooltipDelay` pref through html[data-tips] (the provider follows
// it live); whether a pill may open is read LIVE at each open, so
// "off" keeps the pill for keyboard focus only — never removing the wrapper
// (a child that toggles between tipped and untipped must never remount).
import * as Primitive from "@radix-ui/react-tooltip";
import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import { cn } from "../core/cn";
import { TIP_GAP, TIP_PAD, TIP_SKIP_MS, hoverDelay, tipsMode, tipsSilenced } from "../core/tooltip";

// Every IconButton tips itself, and a few mount outside a PM root (the
// board engine's replay chrome): a Tooltip with no provider above it grows
// a local one instead of throwing — the shared skip-delay is the only
// thing lost, and only there.
const HasProvider = createContext(false);

// The shell writes html[data-tips] in place when the preference changes
// (shell.ts applyPrefs) without re-rendering any island: the provider
// follows the attribute itself, so calm → instant takes effect at once.
function subscribeTips(notify: () => void): () => void {
  const watch = new MutationObserver(notify);
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-tips"] });
  return () => watch.disconnect();
}

export function TooltipProvider({ children }: { children: ReactNode }) {
  const mode = useSyncExternalStore(subscribeTips, () => tipsMode(), () => tipsMode(null));
  return (
    <HasProvider.Provider value={true}>
      <Primitive.Provider delayDuration={hoverDelay(mode) ?? 0} skipDelayDuration={TIP_SKIP_MS}>{children}</Primitive.Provider>
    </HasProvider.Provider>
  );
}

export type TooltipSide = "top" | "bottom" | "left" | "right";

export interface TooltipProps {
  label: ReactNode;
  children: ReactNode;
  side?: TooltipSide;
  /** Held closed (the wrapper stays mounted, so a child that toggles between
   *  tipped and untipped — the segmented icons' checked word — never remounts). */
  disabled?: boolean;
}

/** Keyboard focus shows a pill in every mode; the pointer only when the
 *  person's mode allows hover tips. Press mode shows none. In "off" the
 *  focus must be THIS trigger's: a text field focused elsewhere matches
 *  :focus-visible too, and must not let a hover through. */
function mayOpen(trigger: Element | null): boolean {
  if (tipsSilenced()) return false;
  if (tipsMode() !== "off") return true;
  return trigger !== null && trigger === document.activeElement && trigger.matches(":focus-visible");
}

/** Wraps ONE focusable child (asChild) — the child keeps its own a11y name;
 *  the tooltip is decoration, never the only label. */
export function Tooltip({ label, children, side = "bottom", disabled }: TooltipProps) {
  const provided = useContext(HasProvider);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  // Held closed means CLOSED: a radio checked while its tip showed must not
  // pop the tip back open the moment it is unchecked again — and an open
  // asked for WHILE held is never recorded (radix never reports the close
  // that matches the held `false`, so the stale open would surface later).
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  // A focus open lives only while the trigger holds focus. radix drops a
  // close asked for in the same tick as the open (its controlled setter
  // compares against the `open` not yet rendered), so a focus that moved on
  // at once — showModal's autofocus, then the lightbox focusing itself —
  // left a pill up whose layer ate the dialog's first Esc.
  const byFocus = useRef(false);
  useEffect(() => { if (open && byFocus.current && trigger.current !== document.activeElement) setOpen(false); }, [open]);
  if (!provided) return <TooltipProvider><Tooltip label={label} side={side} disabled={disabled}>{children}</Tooltip></TooltipProvider>;
  return (
    <Primitive.Root open={disabled ? false : open} onOpenChange={(next) => { byFocus.current = next && trigger.current === document.activeElement; setOpen(next && !disabled && mayOpen(trigger.current)); }}>
      <Primitive.Trigger asChild ref={trigger}>{children}</Primitive.Trigger>
      <Primitive.Portal>
        <Primitive.Content side={side} sideOffset={TIP_GAP} collisionPadding={TIP_PAD} className={TIP_FACE} data-kit="">
          {label}
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}

/** The pill a host holds open over a thing that has no element of its own
 *  (an item a canvas paints): `children` is ONE inert element the host
 *  places over the thing's box, and the host owns `open` (its own hover).
 *  A pointer tip, so it follows the person's tips mode and press mode;
 *  the canvas's own hidden button carries the item's accessible name.
 *  A controlled radix root skips the provider's delay, so the hover delay
 *  is kept here: a held open shows after the mode's delay, at once within
 *  the skip window of the last close (a sweep across items reads as one
 *  gesture, never a pill flashed over each). */
export function TooltipAt({ open, label, children, side = "top" }: { open: boolean; label: ReactNode; children: ReactNode; side?: TooltipSide }) {
  const provided = useContext(HasProvider);
  const [shown, setShown] = useState(false);
  const closedAt = useRef(-Infinity);
  useEffect(() => {
    if (!open) { setShown(false); return; }
    const delay = tipsSilenced() ? null : hoverDelay(tipsMode());
    if (delay === null) return;
    let showing = false;
    const show = () => { showing = true; setShown(true); };
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (delay === 0 || performance.now() - closedAt.current < TIP_SKIP_MS) show();
    else timer = setTimeout(show, delay);
    return () => { clearTimeout(timer); if (showing) closedAt.current = performance.now(); };
  }, [open]);
  if (!provided) return <TooltipProvider><TooltipAt open={open} label={label} side={side}>{children}</TooltipAt></TooltipProvider>;
  return (
    <Primitive.Root open={open && shown && !tipsSilenced() && tipsMode() !== "off"}>
      <Primitive.Trigger asChild>{children}</Primitive.Trigger>
      <Primitive.Portal>
        <Primitive.Content side={side} sideOffset={TIP_GAP} collisionPadding={TIP_PAD} className={TIP_FACE} data-kit="">
          {label}
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}

// The ONE pill (DESIGN.md § Component map, "tooltip"): the radix content
// wears `.vt-tip` itself (style.css), the face the document layer paints
// every chrome `.tipd` with (ui/dom/tooltip.ts) — so there is no second copy
// of its tokens here. `[data-kit]` (style.css) keeps it in radix's placed
// wrapper, on the tooltip tier, and plays the transitions.dev tooltip (17)
// as it mounts: a delayed open fades and scales in from --tt-scale on
// --tt-in-dur, a close leaves on --tt-out-dur, a skip-delay hop between
// neighbours lands at once.
const TIP_FACE = "vt-tip";

export function TooltipContent({ className, ...props }: ComponentProps<typeof Primitive.Content>) {
  return <Primitive.Content className={cn(TIP_FACE, className)} data-kit="" {...props} />;
}
