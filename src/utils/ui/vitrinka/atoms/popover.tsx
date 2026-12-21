// Copied from vitrinka/internal/web/src/kit/atoms/popover.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// shadcn Popover on radix, warm tokens. Positioning is radix's — the PM
// surface never hand-rolls a floating layer. Every popover keeps `edgeRoom()`
// clear of the screen (on a phone: 24px gutters, and the bottom above the tab
// bar and home indicator) and caps itself at the height radix says is left,
// scrolling inside instead of running off screen. A numeric
// `collisionPadding` from a caller sets the side gutter; the top still clears
// the phone's head (or the status-bar inset) and the bottom still
// clears the bar. A popover opened from inside a dialog never ends on the
// dialog's own edge: when its foot (or, flipped up, its head) lands within
// 8px of that edge, it steps 8px past it, so two outlines never double up
// (`useDialogEdgeClear`).
//
// It opens and closes as every menu does (transitions.dev menu dropdown 05,
// DESIGN.md § Motion): `.vt-menu` grows it from the side radix placed it on
// (`--radix-popover-content-transform-origin`) on --dropdown-open-dur from
// --dropdown-pre-scale and closes on --dropdown-close-dur to
// --dropdown-closing-scale — keyframes, so radix keeps it mounted while the
// close plays.
import { Popover as Primitive } from "radix-ui";
import { useCallback, useRef, useState, type ComponentProps } from "react";
import { cn } from "../core/cn";
import { edgeRoom } from "../core/edge-room";
import { useKeyboardUp } from "../core/media";
import { useViewActive, useViewOpen } from "../core/view-activity";

export function Popover({ open, defaultOpen = false, onOpenChange, ...props }: ComponentProps<typeof Primitive.Root>) {
  const [localOpen, setLocalOpen] = useState(defaultOpen);
  const change = useCallback((next: boolean) => {
    if (open === undefined) setLocalOpen(next);
    onOpenChange?.(next);
  }, [open, onOpenChange]);
  const visible = useViewOpen(open ?? localOpen, change);
  return <Primitive.Root {...props} open={visible} onOpenChange={change} />;
}
export const PopoverTrigger = Primitive.Trigger;
export const PopoverAnchor = Primitive.Anchor;
export const PopoverClose = Primitive.Close;

/** How far a popover's edge stays from the edge of the dialog it opens in. */
const EDGE_CLEAR = 8;

/** The extra side offset that keeps a popover's far edge off its dialog's
 *  edge. Measured ONCE per opening, after radix places it (the wrapper is
 *  parked at translate(0,-200%) until then, and it is read instead of the
 *  content, whose open zoom scales its box): when the popover's foot (side
 *  bottom) or head (side top) sits within EDGE_CLEAR of the dialog that
 *  holds its trigger, it steps EDGE_CLEAR past that edge. The priority
 *  picker in the new-task dialog ended exactly on the dialog's border. */
function useDialogEdgeClear(): [(node: HTMLDivElement | null) => void, number] {
  const [nudge, setNudge] = useState(0);
  const frame = useRef(0);
  const ref = useCallback((node: HTMLDivElement | null) => {
    cancelAnimationFrame(frame.current);
    if (!node) { setNudge(0); return; }
    let tries = 0;
    const check = () => {
      const box = node.parentElement?.getBoundingClientRect();
      if (!node.isConnected || !box) return;
      if (box.bottom <= 0 && tries++ < 30) { frame.current = requestAnimationFrame(check); return; }
      const dialog = node.id ? document.querySelector(`[aria-controls="${CSS.escape(node.id)}"]`)?.closest('[role="dialog"]') : null;
      if (!dialog) return;
      const edge = dialog.getBoundingClientRect();
      // signed: how far the popover's far edge sits INSIDE the dialog's
      const inside = node.dataset.side === "top" ? box.top - edge.top : node.dataset.side === "bottom" ? edge.bottom - box.bottom : EDGE_CLEAR;
      if (Math.abs(inside) < EDGE_CLEAR) setNudge(EDGE_CLEAR + inside);
    };
    frame.current = requestAnimationFrame(check);
  }, []);
  return [ref, nudge];
}

export function PopoverContent({ className, align = "start", sideOffset = 6, collisionPadding, onCloseAutoFocus, ref, ...props }: ComponentProps<typeof Primitive.Content>) {
  const active = useViewActive();
  const [edgeRef, nudge] = useDialogEdgeClear();
  // (GenesisTools) A caller's ref joins the edge measurement instead of replacing it.
  const setNode = useCallback((node: HTMLDivElement | null) => {
    edgeRef(node);
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  }, [edgeRef, ref]);
  // The room is read at render: the keyboard rising or falling re-reads it.
  useKeyboardUp();
  return (
    <Primitive.Portal>
      <Primitive.Content
        ref={setNode}
        onCloseAutoFocus={(event) => {
          if (!active) event.preventDefault();
          onCloseAutoFocus?.(event);
        }}
        align={align}
        sideOffset={sideOffset + nudge}
        collisionPadding={typeof collisionPadding === "object" ? collisionPadding : edgeRoom(collisionPadding)}
        data-tier="panel"
        className={cn(
          "vt-island vt-menu z-[var(--z-menu)] max-h-[var(--radix-popover-content-available-height)] min-w-[200px] overflow-y-auto rounded-panel border border-hairline-2 p-2 leading-5 text-vk-foreground shadow-float outline-none",
          className,
        )}
        {...props}
      />
    </Primitive.Portal>
  );
}
