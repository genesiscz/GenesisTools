// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/check.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The check face (PM page grammar § 5, polish loop 3 P111): ONE face for a
// row's selection and every kit checkbox — a 16px box on the row's own
// ground with a 1px --hairline-2 ring and --r-check corners; checked, it
// fills with body ink and carries a --bg tick (indeterminate: a --bg dash).
// `.kit-check` (app.css) paints a NATIVE input with it (TaskRow and ItemRow
// `select` — no radix on a row), kit Checkbox paints its radix root's box
// the same way, and the keyboard mark is the one FOCUS_RING.
import { FOCUS_RING } from "./focus";

export const CHECK = `kit-check ${FOCUS_RING}`;
