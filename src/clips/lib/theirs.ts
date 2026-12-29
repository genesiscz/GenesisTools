import { EFFECTS } from "./director";
import type { Proposal } from "./proposals";

/** What a person made his own, and why the tool does not write over it. */

const titleOf = (id: string) => EFFECTS.find((effect) => effect.id === id)?.title ?? id;

/** The proposal stands in the edit in another form than its controls say, because a person changed it in the editor. */
export class ChangedInEditor extends Error {
    constructor(proposal: Proposal) {
        super(`"${titleOf(proposal.effect)}" was changed in the editor. Say replace to use its controls again.`);
    }
}

/** A person took it apart, so there is no effect left that a control could turn. */
export class TakenApart extends Error {
    constructor(proposal: Proposal) {
        super(
            `"${titleOf(proposal.effect)}" was taken apart. Its elements are yours: change or remove them one by one.`
        );
    }
}
