import type { LearningNow } from "./schemas";

/** The one start of a rented GPU that the service waits for. `name` is the id of the copy. */
let now: LearningNow | null = null;

export const wakingNow = (): LearningNow | null => now;

export function setWaking(next: LearningNow | null): void {
    now = next;
}
