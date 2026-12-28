import type { ClipState, Plan } from "./clip-state";
import { sameOps } from "./edit-takes";
import type { Proposal, ProposalsFile } from "./proposals";

/**
 * The change between the edit and a list in which some accepted proposals were worked out anew. What a person changed
 * in the editor stays as he left it.
 */
export function planBetween(before: ClipState, after: ProposalsFile, say: string): Plan {
    const stands = before.file.proposals.filter((item) => item.state === "accepted");
    const wanted = after.proposals.filter((item) => item.state === "accepted");
    const same = (a: Proposal, b: Proposal) => a.id === b.id && sameOps(a, b);
    return {
        remove: stands.filter((item) => !wanted.some((other) => same(item, other))),
        add: wanted.filter((item) => !stands.some((other) => same(item, other))),
        file: after,
        say,
    };
}

export const mergeById = (list: readonly Proposal[], fresh: readonly Proposal[]): Proposal[] =>
    list.map((item) => fresh.find((other) => other.id === item.id) ?? item);
