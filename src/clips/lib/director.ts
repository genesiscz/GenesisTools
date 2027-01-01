import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import { fights } from "./claims";
import type { ClipEffect } from "./clip-effect";
import { goesFirst, inOrder, withinBudget } from "./director-rules";
import { EFFECTS } from "./effects";
import { habit } from "./habit";
import type { Proposal } from "./proposals";
import { type ProposeInput, type Stage, sameMoment, setStage } from "./stage";
import { leavesTrace } from "./trace";
import { choose } from "./variants";

export { goesFirst, isLayout, withinBudget } from "./director-rules";
export { EFFECTS } from "./effects";
export { forgetDrop, habit, learn } from "./habit";
export type { ProposeInput } from "./stage";

/** Below this a proposal is noise. Few and good is the point of the director. */
const MIN_SCORE = 0.2;

/** The same version of a proposal after it was worked out anew, when that version still exists. */
export const sameVersion = (now: Proposal, variant: string | undefined) =>
    choose(now, now.variants?.some(({ id }) => id === variant) ? (variant ?? null) : null);

/**
 * An effect that a person wants in every clip: the strongest of its moments that has room beside the layout and what the
 * clip has already. Where no moment has, it gets a place.
 */
function inEveryClip(
    stage: Stage,
    effect: ClipEffect,
    found: readonly Proposal[],
    stands: readonly Proposal[]
): Proposal[] {
    const isFree = (proposal: Proposal) => !stands.some((other) => fights(proposal, other));
    const byScore = [...found].sort((a, b) => b.score - a.score);
    const best = byScore.find(isFree) ?? stage.placesFor(effect).find(isFree) ?? byScore[0];
    return best ? [{ ...best, always: true }, ...found.filter((proposal) => proposal !== best)] : [];
}

/** What the effects ask for now, before the director weighs one against the other. */
export function candidates(stage: Stage, input: ProposeInput): Proposal[] {
    const previous = input.previous ?? [];
    const decided = previous.filter((proposal) => proposal.state !== "proposed");
    // What a guard wrote into the edit by itself stays marked, so that a person who took it back keeps it back.
    const took = previous.filter((proposal) => proposal.byItself);
    // One that he took or dropped in this clip is his answer for this clip.
    const isWanted = (effect: string) =>
        input.always?.has(effect) && !decided.some((proposal) => proposal.effect === effect);
    const stands = input.always?.size
        ? [
              ...decided.filter((proposal) => proposal.state === "accepted"),
              ...stage.live.filter((effect) => goesFirst(effect.id)).flatMap((effect) => stage.found(effect)),
          ]
        : [];
    return (
        stage.live
            .filter((effect) => !effect.hasOwnList)
            .flatMap((effect) => {
                const weight = habit(effect, input.context.streamer);
                const found = stage.found(effect).map((proposal) => ({ ...proposal, score: proposal.score * weight }));
                return isWanted(effect.id) ? inEveryClip(stage, effect, found, stands) : found;
            })
            // A layout stands for the whole clip, so one that was decided is not asked again when a later scan starts
            // its first stretch somewhere else.
            .filter(
                (proposal) =>
                    (proposal.score >= MIN_SCORE || proposal.tuned || proposal.byHand || proposal.always) &&
                    !decided.some((item) => sameMoment(item, proposal))
            )
            .map((proposal) =>
                took.some((item) => sameMoment(item, proposal)) ? { ...proposal, byItself: true } : proposal
            )
    );
}

/** The decided proposals, those of `refresh` worked out anew. One that finds nothing any more stays as it was. */
export function decidedNow(stage: Stage, { previous = [], refresh, tuned = [] }: ProposeInput): Proposal[] {
    return previous
        .filter((proposal) => proposal.state !== "proposed")
        .map((item) => {
            const effect =
                refresh?.has(item.id) && !item.apart ? EFFECTS.find(({ id }) => id === item.effect) : undefined;

            if (!effect) {
                return item;
            }

            const known = tuned.find((entry) => sameMoment({ ...entry, atSec: entry.momentSec }, item));
            const entry = known ?? { effect: item.effect, momentSec: item.momentSec ?? item.atSec, values: {} };
            const now = stage.one(effect, entry);
            return "refused" in now
                ? item
                : {
                      ...sameVersion(now, item.variant),
                      id: item.id,
                      state: item.state,
                      byItself: item.byItself,
                      byHand: item.byHand,
                  };
        });
}

/** Every proposal of the clip: what was decided before, and what is worth asking now. */
export function propose(input: ProposeInput): Proposal[] {
    const stage = setStage(input);
    const decided = decidedNow(stage, input);
    const dropped = decided.filter((proposal) => proposal.state === "dropped");
    return inOrder([...withinBudget([...decided, ...candidates(stage, input)], stage), ...dropped]);
}

/**
 * An accepted proposal that has no trace left in the edit was taken back with the recorder's own undo or deleted
 * there. It is open again, so that the list never says something that the clip does not show.
 */
export function reopenUndone(proposals: readonly Proposal[], edit: EditProject): Proposal[] {
    return proposals.map((proposal) =>
        proposal.state === "accepted" && !proposal.apart && proposal.ops.length > 0 && !leavesTrace(proposal.ops, edit)
            ? { ...proposal, state: "proposed" as const }
            : proposal
    );
}
