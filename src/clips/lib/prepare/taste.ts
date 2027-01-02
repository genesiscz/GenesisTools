import { EFFECTS, goesFirst, isLayout } from "../director";
import { type ClipLook, limitsOf, OWNERS_LOOK } from "../look";
import { DRAFT, inMode } from "../modes";
import type { Proposal } from "../proposals";

/** What carries the words of the clip. It is there for the whole clip and is no decoration. */
const CARRIES_WORDS: ReadonlySet<string> = new Set(["acting-captions", "hook-text"]);
/**
 * A person looks first: a number or a fact that a machine read (in a real clip one of them was wrong), and taking the
 * music out, which takes the sound of the game with it. Both are offered and never put in by themselves.
 */
const NEEDS_A_LOOK: ReadonlySet<string> = new Set(["score-change", "fact-check", "called-it", "music-out"]);
/** Which parts tell a story is the opinion of a model. It takes a minute out of a clip, so a person says yes to it. */
const A_PERSON_DECIDES: ReadonlySet<string> = new Set(["tell-it-short"]);
/** What a draft consists of: where things stand, and which seconds it has. */
export const isDraftBase = (effect: string) => goesFirst(effect) && !A_PERSON_DECIDES.has(effect);
/** An effect that is good once is restless when it comes back. A person can take the others from the list. */
function mostOf(id: string, look: ClipLook): number {
    const effect = EFFECTS.find((item) => item.id === id);
    return effect ? limitsOf(look, id, effect.limits).most : Number.POSITIVE_INFINITY;
}

/** The guards that act without a question. What the others offer, such as a cut in another place, waits for a person. */
const guards = new Set(EFFECTS.filter((effect) => effect.acceptsItself).map((effect) => effect.id));
const OFFERED = new Set(EFFECTS.filter((effect) => effect.onlyOffered).map((effect) => effect.id));
const ASKS = new Set(EFFECTS.filter((effect) => effect.guard && !effect.acceptsItself).map((effect) => effect.id));
const best = (a: Proposal, b: Proposal) => b.score - a.score || a.atSec - b.atSec;

/**
 * What `prepare` takes of the open proposals once the layout stands: guards, words, and few good effects. Words that a
 * model on this Mac `heard` stay a proposal: in six real clips it wrote whole lines that nobody said.
 */
export function worthTaking(
    proposals: readonly Proposal[],
    { heard = false, look = OWNERS_LOOK }: { heard?: boolean; look?: ClipLook } = {}
): Proposal[] {
    const open = proposals.filter(
        (item) =>
            item.state === "proposed" &&
            item.ops.length > 0 &&
            !item.held &&
            !isLayout(item.effect) &&
            !ASKS.has(item.effect) &&
            !(OFFERED.has(item.effect) && !item.always && !item.tuned && !item.byHand) &&
            !A_PERSON_DECIDES.has(item.effect) &&
            !(heard && CARRIES_WORDS.has(item.effect))
    );
    const always = open.filter(
        (item) => guards.has(item.effect) || CARRIES_WORDS.has(item.effect) || goesFirst(item.effect) || item.always
    );
    const taken = proposals.filter((item) => item.state === "accepted" && !goesFirst(item.effect));
    const picks: Proposal[] = [];

    const sure = open.filter(
        (item) => !always.includes(item) && !NEEDS_A_LOOK.has(item.effect) && item.score >= DRAFT.sure[item.size]
    );

    for (const item of sure.sort(best)) {
        const same = [...taken, ...picks].filter((other) => other.size === item.size && !always.includes(other));
        const fits =
            item.size === "star"
                ? same.length === 0
                : item.size === "large"
                  ? same.length < inMode(DRAFT.large.most, look.mode) &&
                    same.every((other) => Math.abs(other.atSec - item.atSec) >= inMode(DRAFT.large.apartSec, look.mode))
                  : same.filter((other) => !guards.has(other.effect) && !CARRIES_WORDS.has(other.effect)).length <
                    inMode(DRAFT.small, look.mode);

        const again = [...taken, ...picks].filter((other) => other.effect === item.effect).length;

        if (fits && again < mostOf(item.effect, look)) {
            picks.push(item);
        }
    }

    return [...always, ...picks];
}
