// Copied from vitrinka/internal/web/src/kit/layout/modal.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Modal (DESIGN.md § Per anatomy "dialog", § Motion "dialog, confirm"): ONE
// dialog anatomy — `sm` (--w-modal, 440: a form, a confirm), `md` (--w-quick,
// 640: the composer, a report form), `center` (--w-center-peek, 960). Every
// size hangs at 18vh and grows DOWNWARD (a hint appearing under a field never
// moves the field being typed in), and a phone keyboard lifts it — the mobile
// shell's --m-kb, never above the status bar (--sa-t) + 16px, its foot 16px
// clear of the home indicator (--sa-b). It centres on the content frame
// (`align="content"`, the sidebar's live width in --pm-modal-shift) or the
// viewport. The panel is L1 with a --hairline-2 ring, --r-panel and the one
// soft --shadow-card (data-surface="floating").
//
// - The title is --t-h3 at the 24 insets (the h3 role's home inside a
//   dialog), unless the form types its title (a task's, on --t-task, in the
//   body): then the dialog names itself sr-only.
// - A form's head reads glyph · KIND · destination · consequence: the 16
//   glyph in the 20 lead box (it may be a Change type trigger), the KIND in
//   the kicker voice at +28, the destination in the control voice
//   (ModalPick: a Button ghost sm with its caret), what happens next in
//   --t-meta --text-3. `head` (a free crumb line) is the deprecated twin.
// - `ModalBody` holds the fields 24 in with 16 between them and scrolls;
//   `ModalFooter` is one full-bleed --hairline, a hint slot at the left,
//   Cancel (quiet) then ONE primary carrying its shortcut.
// - The head, the title and the body are `data-region="column"` (a dialog
//   body's x-set starts at dialog + 24).
// - Motion (transitions.dev 06): the panel scales up from --modal-scale on
//   --modal-open-dur and dips to --modal-scale-close on --modal-close-dur,
//   on --modal-ease; the scrim fades on the same clock (app.css .kit-modal,
//   .kit-scrim). Reduced motion and press mode land at once.
//
// The kit Confirm paints the same panel and hang through MODAL_PANEL /
// modalHang. A Modal opened inside another stays two levels at most: the inner one
// draws no second scrim and hangs --sp-3 lower. Built on the radix Dialog,
// so focus trap, scroll lock and the title contract are the proven ones.
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { createContext, forwardRef, useContext, useLayoutEffect, useRef, type ButtonHTMLAttributes, type KeyboardEventHandler, type ReactNode, type RefObject } from "react";
import { cn } from "../core/cn";
import { KICKER_FACE } from "../atoms/text";
import { Button } from "../atoms/button";
import { ChevronDown } from "../atoms/icons";

const Depth = createContext(0);

export type ModalSize = "sm" | "md" | "center";

export interface ModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Every modal names itself; srOnlyTitle when the body has its own head. */
  title: ReactNode;
  srOnlyTitle?: boolean;
  /** The form's 16 glyph (its type; a Change type trigger may wrap it). */
  glyph?: ReactNode;
  /** The form's KIND ("New bug", "Report a problem"), in the kicker voice.
   *  A `kind` draws the head, and the title is said sr-only. */
  kind?: ReactNode;
  /** Where it lands: a ModalPick (the control voice), or plain words. */
  destination?: ReactNode;
  /** What happens next ("the team triages it first"), --t-meta --text-3. */
  consequence?: ReactNode;
  description?: ReactNode;
  size?: ModalSize;
  /** content (default): centred on the content frame · viewport. */
  align?: "content" | "viewport";
  /** The panel's own keys, before the page hears them (a studio that
   *  listens on window keeps its keys out of an open dialog). */
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  /** Closed, focus lands here once the close has let go of the panel (the
   *  menu item that opened it is gone by then); else Radix's own return. */
  returnFocus?: RefObject<HTMLElement | null>;
  /** Radix's close focus hook, for a caller that decides it itself. */
  onCloseAutoFocus?: (event: Event) => void;
  children: ReactNode;
  className?: string;
  "data-e2e"?: string;
}

/** The ONE modal panel face: L1, a --hairline-2 ring, --r-panel, the soft
 *  shadow, its own 20px line base (portalled to <body>, 14px/1.5 = 21px
 *  lines would leave the grid); `.kit-modal` carries the 06 motion. */
export const MODAL_PANEL =
  "kit-modal fixed z-[var(--z-dialog)] -translate-x-1/2 rounded-[var(--r-panel)] border border-solid border-hairline-2 bg-vk-background leading-5 text-vk-foreground shadow-[var(--shadow-card)] outline-none";

/** The ONE scrim under a dialog, a confirm and a sheet: `.kit-scrim` fades on
 *  its panel's clock. */
export const MODAL_SCRIM = "kit-scrim fixed inset-0 z-[var(--z-dialog)] bg-scrim";

/** The hang: 18vh from the top, lifted by a phone keyboard, its room to the
 *  viewport's foot (16px clear of the home indicator and the keyboard).
 *  Written whole: Tailwind reads class names off the source text. */
const HANG = "top-[max(calc(var(--sa-t,0px)+16px),calc(18vh-var(--m-kb,0px)))] max-h-[calc(100dvh-max(calc(var(--sa-t,0px)+16px),calc(18vh-var(--m-kb,0px)))-16px-var(--sa-b,0px)-var(--m-kb,0px))]";

/** Where a modal stands: the hang, and the centre of the content frame or
 *  the viewport. */
export function modalHang(align: "content" | "viewport" = "content"): string {
  return cn(HANG, align === "content" ? "left-[calc(50%+var(--pm-modal-shift,0px)/2)]" : "left-1/2");
}

/** The dialog's title: --t-h3 (when nothing is typed). */
export const MODAL_TITLE = "m-0 [font:var(--t-h3)] text-vk-foreground";
/** A Modal head's KIND ("New bug", "Report a problem"): the kicker voice,
 *  so the destination is the head's only brighter part. */
export const MODAL_HEAD_KIND = `${KICKER_FACE} whitespace-nowrap`;
/** Its description: --t-meta in the predicate ink. */
export const MODAL_DESCRIPTION = "m-0 [font:var(--t-meta)] text-vk-muted-foreground";

const sizes: Record<"sm" | "md" | "center", string> = {
  sm: "w-[min(var(--w-modal),calc(100vw-32px))]",
  md: "w-[min(var(--w-quick),calc(100vw-32px))]",
  center: "w-[min(var(--w-center-peek),calc(100vw-32px))] h-[calc(100dvh-max(calc(var(--sa-t,0px)+16px),calc(18vh-var(--m-kb,0px)))-16px-var(--sa-b,0px)-var(--m-kb,0px))]",
};

/** The head's separator: one faint ·. */
function HeadSep() {
  return <span aria-hidden="true" className="shrink-0 text-faint">·</span>;
}

/** A form's destination ("Acme Shop ⌄"): the control voice — a Button ghost
 *  sm with its caret, a Combobox or menu trigger (it forwards its ref). */
export const ModalPick = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { children: ReactNode }>(function ModalPick(
  { children, className, ...props },
  ref,
) {
  return (
    <Button ref={ref} variant="ghost" size="sm" className={cn("kit-modal-pick min-w-0 shrink text-vk-foreground", className)} {...props}>
      <span className="min-w-0 truncate">{children}</span>
      <ChevronDown size={12} aria-hidden="true" className="shrink-0 text-faint" />
    </Button>
  );
});

/** (GenesisTools) Where focus goes as a modal closes: nowhere else once the caller's hook vetoes, then the named
 *  target, then what was focused when it opened (this wrapper renders no Radix trigger to return to). */
export function returnModalFocus(e: Event, { onCloseAutoFocus, returnFocus, opener }: { onCloseAutoFocus?: (event: Event) => void; returnFocus?: HTMLElement | null; opener?: HTMLElement | null }) {
  onCloseAutoFocus?.(e);
  if (e.defaultPrevented) return;
  const el = [returnFocus, opener].find((node) => node?.isConnected && node !== node.ownerDocument.body);
  if (!el) return;
  e.preventDefault();
  el.focus();
}

export function Modal({ open, onOpenChange, title, srOnlyTitle, glyph, kind, destination, consequence, description, size = "sm", align = "content", onKeyDown, returnFocus, onCloseAutoFocus, children, className, "data-e2e": e2e }: ModalProps) {
  const depth = useContext(Depth);
  // Read in the opening commit, before the dialog takes the focus.
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (open) opener.current = document.activeElement as HTMLElement | null;
  }, [open]);
  const crumb = kind !== undefined && kind !== null && kind !== false ? (
    <>
      {glyph ? <span className="kit-modal-glyph flex w-[var(--row-col-type)] shrink-0 items-center [&_svg]:size-4">{glyph}</span> : null}
      <span className={MODAL_HEAD_KIND}>{kind}</span>
      {/* Plain words name where it lands in a destination picker's own
          face (meta 500 --text), so a picker and its words read alike. */}
      {destination ? <><HeadSep />{typeof destination === "string" ? <span className="min-w-0 truncate font-medium text-vk-foreground">{destination}</span> : destination}</> : null}
      {consequence ? <><HeadSep /><span className="min-w-0 truncate text-faint">{consequence}</span></> : null}
    </>
  ) : null;
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        {depth === 0 ? <DialogPrimitive.Overlay className={MODAL_SCRIM} /> : null}
        <DialogPrimitive.Content
          data-notification-modal=""
          data-surface="floating"
          data-e2e={e2e}
          style={depth > 0 ? { marginTop: `calc(${depth} * var(--sp-3))` } : undefined}
          onKeyDown={onKeyDown}
          onCloseAutoFocus={(e) => returnModalFocus(e, { onCloseAutoFocus, returnFocus: returnFocus?.current, opener: opener.current })}
          className={cn(MODAL_PANEL, modalHang(align), "flex flex-col overflow-hidden", sizes[size], className)}
        >
          {crumb ? <div className="kit-modal-head flex min-h-[var(--ctl-h-sm)] min-w-0 items-center gap-2 px-6 pt-6 [font:var(--t-meta)] text-vk-muted-foreground" data-region="column">{crumb}</div> : null}
          <DialogPrimitive.Title className={cn(MODAL_TITLE, "px-6 pt-6", (srOnlyTitle || crumb) && "sr-only")} data-region="column">{title}</DialogPrimitive.Title>
          <DialogPrimitive.Description className={description && !srOnlyTitle && !crumb ? cn(MODAL_DESCRIPTION, "px-6 pt-1") : "sr-only"}>
            {description ?? "Dialog"}
          </DialogPrimitive.Description>
          <Depth.Provider value={depth + 1}>
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-2">{children}</div>
          </Depth.Provider>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/** The fields: 24px in, 16px between them; it scrolls while the footer
 *  stays (the panel's room is the hang's). A dialog body's column region. */
export function ModalBody({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("kit-modal-body flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 pb-6 pt-2", className)} data-region="column">{children}</div>;
}

/** The modal's action row: ONE full-bleed --hairline, a hint slot at the
 *  left, the verbs at the right (Cancel quiet, then the one primary with
 *  its shortcut) — a keep-clear area a notice lifts above. */
export function ModalFooter({ hint, children, className }: { hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div data-toast-clear="" className={cn("kit-modal-foot flex shrink-0 items-center gap-2 border-0 border-t border-solid border-hairline px-6 py-3", className)}>
      {hint ? <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3 [font:var(--t-meta)] text-vk-muted-foreground">{hint}</div> : null}
      <div className="ml-auto flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}
