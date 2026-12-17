// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/domain/task.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The task as the domain layer knows it (Vitrinka for Teams D8): the kit
// defines its own shape, so a surface maps its records onto it at the door
// and no domain component imports a module's types. The picker offers it and
// the row paints it; the key is the server's ("VIT-12"), printed as given,
// never composed here.
export interface TaskOption {
  id: number;
  /** The server's key ("VIT-12"), printed as given. */
  key: string;
  title: string;
  /** The type's word ("bug", "story"); a kit glyph paints it when one is named so. */
  type?: string;
  /** The state's word ("In review"), said to a screen reader beside the dot. */
  stateWord?: string;
  /** The dot's colour, a token reference (`var(--color-state-review)`). */
  stateColour?: string;
  project?: string;
}

/** A task's priority as the kit's marks read it; "" is none. */
export type PriorityKey = "urgent" | "high" | "medium" | "low" | "";

/** The priority's word, Title case ("Medium"): the ONE map the marks, the
 *  pickers and the register print (moved here from pm/components/task-bits). */
export const PRIORITY_LABEL: Record<Exclude<PriorityKey, "">, string> = { urgent: "Urgent", high: "High", medium: "Medium", low: "Low" };
