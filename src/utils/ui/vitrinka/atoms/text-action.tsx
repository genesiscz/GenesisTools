// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/atoms/text-action.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// TextAction: the quiet worded action (DESIGN.md § Where actions live;
// polish loop 2, P45/P104) — every worded inline verb on the ONE quiet verb
// face (QUIET_VERB, kit/core/control-variants): sentence case in the meta
// role, the predicate ink at rest and body ink on hover, never mono caps,
// never under 11px, never an accent hover. A caller's `className=
// "text-vk-accent"` still marks its one go-verb; `danger` reads in the bug
// red. A section's ONE verb at its kicker line's end, a row's verb, a
// form's Cancel, Retry beside a failed read. An actionable FACT is a
// FactButton (its line's font), never this.
//
// On a finger it is a 44×44 target: style.css's coarse sweep gives every
// button its 44px height, the width floor is QUIET_VERB's (Cancel, Retry,
// Add measured 21–42px wide); the label keeps its left edge. A toggle
// (`aria-pressed`) reads as on in body ink at rest — never only a label
// swap.
//
// Deeper round (C2.7): it forwards its ref and takes every button prop
// through, so a popover or menu trigger (`PopoverTrigger asChild`, a
// PeoplePicker's child) can be the section's ONE quiet verb.
import { forwardRef, type ButtonHTMLAttributes, type MouseEvent, type ReactNode } from "react";
import { cn } from "../core/cn";
import { QUIET_VERB } from "../core/control-variants";

export interface TextActionProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick" | "className"> {
  children: ReactNode;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  /** A destructive verb: its word in the bug red. */
  danger?: boolean;
  className?: string;
}

export const TextAction = forwardRef<HTMLButtonElement, TextActionProps>(function TextAction({ children, onClick, disabled, danger, className, type = "button", ...rest }, ref) {
  return (
    <button
      ref={ref}
      type={type}
      onClick={onClick}
      disabled={disabled}
      className={cn(QUIET_VERB, danger && "text-[var(--color-type-bug)]", className)}
      {...rest}
    >
      {children}
    </button>
  );
});
