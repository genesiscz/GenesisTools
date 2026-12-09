// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/atoms/button.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Buttons (Vitrinka for Teams D12; DESIGN.md § Component map, § Where
// actions live): calm from spacing, not from removing actions. One primary
// per surface (accent fill), secondaries bordered on surface-2, ghosts for
// toolbars and every IconButton, danger only where a confirm follows; every
// word is the meta register at 500. An inline worded verb is `TextAction`
// (./text-action) — `variant="quiet"` is deprecated and paints its face. The
// classes live in core/control-variants (`kitButtonClass`, beside the legacy
// `.btn` faces), so the kit carries ONE button system and no
// class-variance-authority. Heights are the control tokens, so density
// tightens them without a prop; an icon-only button must name itself and
// tips it. There is no preflight (style.css owns the reset and leaves
// <button> to the UA), so every variant without a fill or a border of its
// own clears them — a ghost must not wear the UA's grey bevel.
import { forwardRef, useId, type ButtonHTMLAttributes, type MouseEvent, type ReactNode } from "react";
import { cn } from "../core/cn";
import { kitButtonClass, type KitButtonSize, type KitButtonVariant } from "../core/control-variants";
import { ButtonKey } from "./kbd";
import { Tooltip, type TooltipSide } from "./tooltip";

/** The kit Button's classes (an alias of `kitButtonClass`), for a link or a
 *  primitive that must wear a button's face. */
export const buttonStyles = kitButtonClass;

export type { KitButtonSize, KitButtonVariant } from "../core/control-variants";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** primary · secondary (default) · ghost · danger. `quiet` is
   *  `@deprecated unify` — use `TextAction`; it paints the quiet verb's face. */
  variant?: KitButtonVariant | null;
  size?: KitButtonSize | null;
  /** A shortcut shown after the label, e.g. "⌘↵" — the ONE key face
   *  (ButtonKey, polish loop 6 K6-14), paint only, so a shortcut never
   *  renames its button. */
  shortcut?: string;
  /** The ONE pressed face (polish loop 6, K6-6b; loop 7, K7-14): pressed
   *  WITH GROUND — the fill 10% of the body ink into L3, the ring
   *  --hairline-2 (a bordered verb's border too), body ink; the caller sets
   *  aria-pressed or aria-expanded. */
  pressed?: boolean;
  /** Why the verb cannot run yet (IconButton's contract): the button stays
   *  focusable and aria-disabled, its tip and accessible description say
   *  the reason, and a press does nothing. A native `disabled` never tells. */
  reason?: string;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant, size, shortcut, pressed, reason, className, children, type = "button", onClick, ...props },
  ref,
) {
  const reasonId = useId();
  const refuse = (e: MouseEvent<HTMLButtonElement>) => { e.preventDefault(); e.stopPropagation(); };
  const button = (
    <button
      ref={ref}
      type={type}
      className={cn(kitButtonClass({ variant, size }), pressed && "kit-btn-pressed", reason && (variant === "primary" ? "cursor-default bg-surface-2! text-faint! hover:brightness-100 active:scale-100" : "cursor-default opacity-45 active:scale-100"), className)}
      data-pressed={pressed || undefined}
      {...props}
      aria-disabled={reason ? true : props["aria-disabled"]}
      aria-describedby={reason ? reasonId : props["aria-describedby"]}
      onClick={reason ? refuse : onClick}
    >
      {children}
      {shortcut ? <ButtonKey flush>{shortcut}</ButtonKey> : null}
    </button>
  );
  if (!reason) return button;
  return <><Tooltip label={reason} side="top">{button}</Tooltip><span id={reasonId} hidden>{reason}</span></>;
});

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label" | "children"> {
  /** The name the button is announced and tipped by. */
  "aria-label": string;
  icon: ReactNode;
  /** sm 28 (a row's end, a head slot, panel chrome) · md 32 (default). */
  size?: "sm" | "md";
  /** The tip's words (default: the aria-label); `false` leaves it bare. */
  tip?: ReactNode | false;
  /** Where the tip lands (default below). */
  tipSide?: TooltipSide;
  /** Hide the tooltip (the label is visible next to it); `tip={false}`. */
  untipped?: boolean;
  /** A preference that is on (a page preference in the head slot, a view
   *  toggle): the ONE pressed face, and `aria-pressed` unless the caller
   *  names the state itself (aria-pressed or aria-expanded). */
  pressed?: boolean;
  /** Why the verb cannot run here: the button stays focusable and
   *  aria-disabled, its tip and accessible description say the reason, and
   *  a press does nothing. A native `disabled` button takes no pointer and
   *  no focus, so its tip never opens and the reason is never told. */
  reason?: string;
}

/** The ONE icon button: a square ghost on the control heights, its 16px
 *  glyph centred; rest in the predicate ink (--text-2), hover the wash
 *  and body ink. On a finger the 28 box is a 44 target (style.css's coarse
 *  sweep gives its height, the width is its own — vt-1730, the floor the
 *  legacy `.btn-icon.btn-sm` had in the PM app). It tips itself with its
 *  name; an expanded popup trigger holds its tip (the layer it opened IS the
 *  explanation) while an expanded disclosure still tips. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { icon, size = "md", tip, tipSide, untipped, pressed, reason, className, type = "button", onClick, ...props },
  ref,
) {
  const reasonId = useId();
  const refuse = (e: MouseEvent<HTMLButtonElement>) => { e.preventDefault(); e.stopPropagation(); };
  const named = props["aria-pressed"] !== undefined || props["aria-expanded"] !== undefined;
  const button = (
    <button
      ref={ref}
      type={type}
      className={cn(
        kitButtonClass({ variant: "ghost", size }),
        size === "sm" ? "w-[var(--ctl-h-sm)] px-0 pointer-coarse:min-w-11" : "w-[var(--ctl-h)] px-0",
        pressed && "kit-btn-pressed",
        reason && "cursor-default opacity-45 active:scale-100",
        className,
      )}
      data-pressed={pressed || undefined}
      aria-pressed={pressed === undefined || named ? undefined : pressed}
      {...props}
      aria-disabled={reason ? true : props["aria-disabled"]}
      aria-describedby={reason ? reasonId : props["aria-describedby"]}
      onClick={reason ? refuse : onClick}
    >
      {icon}
    </button>
  );
  const told = reason ? <span id={reasonId} hidden>{reason}</span> : null;
  if (untipped || tip === false) return <>{button}{told}</>;
  const expanded = props["aria-expanded"] === true || props["aria-expanded"] === "true";
  const popup = !!props["aria-haspopup"] && props["aria-haspopup"] !== "false";
  return <><Tooltip label={reason ?? tip ?? props["aria-label"]} side={tipSide} disabled={expanded && popup}>{button}</Tooltip>{told}</>;
});
