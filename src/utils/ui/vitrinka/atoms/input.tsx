// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/atoms/input.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
import { forwardRef, type InputHTMLAttributes } from "react";
import { cn } from "../core/cn";
import { QUIET_FIELD, lineFace, textControlClassName, type TextControlVariant } from "../core/control-variants";

// The underlined rule field is a 28px box (the segmented controls and
// picker triggers it sits beside): its padding and 1.4 line height alone
// came to 27px, off the 4px grid. The touch floor still lifts it to 44px.
const variantBox: Partial<Record<TextControlVariant, string>> = { rule: "box-border h-7 py-0" };

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  className?: string;
  /** line (the default: a typed value is a line, never a box — shell polish
   *  2026-11-11) · quiet: an editable property value (`QUIET_FIELD` in
   *  kit/core/control-variants, the string ui/dom input() paints too) — or
   *  one of the legacy faces (rule, unstyled). `box` is
   *  @deprecated unify: it paints the line at `size="sm"`. */
  variant?: "box" | "quiet" | TextControlVariant;
  /** The line's size: sm `--ctl-h-sm` in the meta role (settings, bands) ·
   *  md `--ctl-h` in the body role (dialogs). Default md; a `box` (or no
   *  variant) defaults to sm, the face it painted. */
  size?: "sm" | "md";
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { className, variant, size, autoComplete = "off", ...props },
  ref,
) {
  if (variant === "quiet") return <input {...props} ref={ref} autoComplete={autoComplete} className={cn(QUIET_FIELD, className)} />;
  if (variant === undefined || variant === "box" || variant === "default" || variant === "line") {
    const lined = variant === "line" ? size ?? "md" : size ?? "sm";
    return <input {...props} ref={ref} autoComplete={autoComplete} className={cn(lineFace(lined), className)} />;
  }
  return <input {...props} ref={ref} autoComplete={autoComplete} className={textControlClassName(variant, cn(variantBox[variant], className))} />;
});
