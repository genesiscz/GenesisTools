/** What an integration found and nobody judged: triage offers it for a drop, and a routine lists it. */
import type { Item } from "./item";

/** After this many days with no change, what an integration found is offered for a drop. */
export const UNTOUCHED_DAYS = 7;

/**
 * Found by an integration, still not judged, and not changed since `since`. What an agent spotted never counts: somebody
 * filed that on purpose, and its age says nothing about it.
 */
export function isUntouchedFind(
    item: Item,
    { now, days = UNTOUCHED_DAYS, since = item.updatedTs }: { now: Date; days?: number; since?: string }
): boolean {
    const age = now.getTime() - new Date(since).getTime();
    return item.state === "spotted" && item.fields.origin !== undefined && age >= days * 86_400_000;
}
