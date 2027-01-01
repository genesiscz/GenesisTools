import { ROWS } from "./index.generated";
import type { TransitionRow } from "./types";

export * from "./types";

/** The library of transitions, one file per row. */
export const TRANSITIONS: readonly TransitionRow[] = ROWS;

export function transitionRow(id: string): TransitionRow | undefined {
    return TRANSITIONS.find((row) => row.id === id);
}
