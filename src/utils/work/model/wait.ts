/** The words a wait uses for the owner, matched without case as the store matches a who. */
const OWNER_WHO: ReadonlySet<string> = new Set(["owner", "me"]);

/** True when a wait names the owner ("owner" or "me"). */
export function waitsForOwner(who: string): boolean {
    return OWNER_WHO.has(who.trim().toLowerCase());
}
