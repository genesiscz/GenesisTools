// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/atoms/spinner.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// React adapter of `ui/dom/spinner.ts` — the same `.vt-spin` arc, the same
// status semantics. Use it wherever a read is in flight and the surface must
// keep its geometry (the ⌘K input slot); never as a
// page-level loading message.
import type { ComponentProps, CSSProperties } from "react";
import { cn } from "../core/cn";

export interface SpinnerProps extends Omit<ComponentProps<"span">, "children"> {
  /** Accessible name; the default reads "Loading". */
  label?: string;
  /** Diameter in px (the CSS default is 14). */
  size?: number;
}

export function Spinner({ label = "Loading", size, className, style, ...props }: SpinnerProps) {
  const sized: CSSProperties | undefined = size ? { ...style, ["--vt-spin-size" as string]: `${size}px` } : style;
  return <span role="status" aria-label={label} className={cn("vt-spin", className)} style={sized} {...props} />;
}
