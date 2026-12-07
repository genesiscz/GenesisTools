// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/atoms/field.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Field (PM page grammar § 18, polish loop 3 K3-13, P51): a labelled
// control in a form — the label in --t-meta predicate ink OVER the control,
// a hint under it in the faint ink; an error replaces the hint in the
// error ink (--danger, never the rationed accent: DESIGN.md § Colour roles)
// and marks the control aria-invalid, so the red lands on the words that
// explain it and never on a second, third or fourth line. The field draws no rule
// of its own — the control (Input variant="line") draws its one underline —
// and wears no legacy settings class.
//
// The label names the control: wrapped (implicit) by default, by `htmlFor`
// when the control carries its own id, or by aria-labelledby when the
// control is a `group` of controls. The note is the control's
// description (aria-describedby), never part of its name.
import { Children, cloneElement, isValidElement, useId, type ReactElement, type ReactNode } from "react";
import { cn } from "../core/cn";

export interface FieldProps {
  label: ReactNode;
  /** A line under the control, in the faint ink. */
  hint?: ReactNode;
  /** Replaces the hint in the red and sets the control's aria-invalid. */
  error?: ReactNode;
  /** The control's id, when it is not wrapped by the label. */
  htmlFor?: string;
  /** The control is a GROUP of controls (a segmented choice, a set of
   *  radios): the label names the group through aria-labelledby and wraps
   *  nothing. A wrapping <label> names only its first control, so it would
   *  rename that one option to the field's label ("Language" for
   *  "English") for assistive tech (vt-2739). A group that names itself
   *  (aria-label, aria-labelledby) keeps its own name. */
  group?: boolean;
  /** The control spans the field's width (default); false sizes it to itself. */
  block?: boolean;
  className?: string;
  children?: ReactNode;
}

const LABEL = "min-w-0 [font:var(--t-meta)] text-vk-muted-foreground";

type ControlProps = { "aria-invalid"?: boolean | "true" | "false"; "aria-describedby"?: string; "aria-label"?: string; "aria-labelledby"?: string };

export function Field({ label, hint, error, htmlFor, group, block = true, className, children }: FieldProps) {
  const noteId = useId();
  const labelId = useId();
  const note = error ?? hint;
  // One control: it learns its description and, on an error, aria-invalid.
  const only = Children.count(children) === 1 && isValidElement(children) ? (children as ReactElement<ControlProps>) : null;
  const control = only
    ? cloneElement(only, {
        "aria-invalid": error ? true : only.props["aria-invalid"],
        "aria-describedby": [only.props["aria-describedby"], note ? noteId : ""].filter(Boolean).join(" ") || undefined,
        // a group that does not name itself is named by the field's label
        ...(group && !only.props["aria-label"] && !only.props["aria-labelledby"] ? { "aria-labelledby": labelId } : {}),
      })
    : children;
  return (
    <div className={cn("kit-field min-w-0 gap-1", block ? "grid" : "inline-grid", className)} data-invalid={error ? "" : undefined}>
      {htmlFor ? (
        <>
          <label htmlFor={htmlFor} className={LABEL}>{label}</label>
          {control}
        </>
      ) : group ? (
        <>
          <span id={labelId} className={LABEL}>{label}</span>
          {control}
        </>
      ) : (
        <label className={cn("min-w-0 gap-1", block ? "grid" : "inline-grid")}>
          <span className={LABEL}>{label}</span>
          {control}
        </label>
      )}
      {note ? (
        <span id={noteId} className={cn("min-w-0 [font:var(--t-meta)]", error ? "text-[var(--danger)]" : "text-faint")} role={error ? "alert" : undefined}>
          {note}
        </span>
      ) : null}
    </div>
  );
}
