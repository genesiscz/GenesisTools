// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/sections.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// A list's rows under their headings: the ONE grouping the Combobox, the
// facet list and a command dialog read when an option names its `section`
// (a people list's Members · Agents · Names on tasks). No React, nothing of
// cmdk: the facet list loads it lazily and the pickers share it.

/** The rows under each heading, headings in first-seen order and each row
 *  in the caller's; a row of no section stands under `rest` ("" for none). */
export function sectionOptions<O extends { section?: string }>(options: readonly O[], rest = ""): Array<{ heading: string; rows: O[] }> {
  const out: Array<{ heading: string; rows: O[] }> = [];
  for (const o of options) {
    const heading = o.section ?? rest;
    const at = out.find((s) => s.heading === heading);
    if (at) at.rows.push(o);
    else out.push({ heading, rows: [o] });
  }
  return out;
}
