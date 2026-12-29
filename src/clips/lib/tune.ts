import { withFollowers } from "./audience/follow";
import { planAudience } from "./audience/plan";
import { isBleep } from "./audience/rude-words";
import type { ClipEffect } from "./clip-effect";
import { onClip } from "./clip-line";
import { mergeById, planBetween } from "./clip-plan";
import { mayStand } from "./clip-proposals";
import { type ClipState, commit, openClip, type Plan, refreshList, type Trust, withFile } from "./clip-state";
import { decidedNow, EFFECTS, isLayout, propose } from "./director";
import { wholePicture } from "./effects/whole-picture";
import { type EffectReport, explain, whenOf, whereItComes } from "./explain";
import { amountOf, CAPTION_EFFECTS, CHAT_EFFECTS, type ClipLook, ZOOM_EFFECTS } from "./look";
import { checkValues, mergeValues, type ParamValues } from "./params";
import { worthTaking } from "./prepare/taste";
import type { Proposal, ProposalsFile, TunedEntry } from "./proposals";
import { isSeenAt } from "./scenes/face-alone";
import { type ClipScenes, noGameIn } from "./scenes/spans";
import { covers, momentOf, momentOfEntry, sameMoment, setStage } from "./stage";
import { ChangedInEditor, TakenApart } from "./theirs";

/** What a person changes about a clip by its controls. Each change is planned first, so that a still can show it. */

export { planBetween } from "./clip-plan";
export { ChangedInEditor, TakenApart } from "./theirs";

const titleOf = (id: string) => effectOf(id).title;

const apartLayout = ({ file }: ClipState) => file.proposals.find((item) => item.apart && isLayout(item.effect));

/** The effect stops being one: what it put into the edit stays, and the director keeps off it. */
export function planApart(state: ClipState, id: string): Plan {
    const proposal = proposalOf(state, id);

    if (proposal.state !== "accepted" || proposal.ops.length === 0) {
        throw new Error(`"${titleOf(proposal.effect)}" is not in the clip, so there is nothing to take apart`);
    }

    const proposals = state.file.proposals.map(
        (item): Proposal => (item.id === id ? { ...item, apart: true, changedInEditor: undefined } : item)
    );
    return { remove: [], add: [], file: { ...state.file, proposals }, say: `${titleOf(proposal.effect)}, taken apart` };
}

export function effectOf(id: string): ClipEffect {
    const effect = EFFECTS.find((item) => item.id === id);

    if (!effect) {
        throw new Error(`No effect ${id}. Effects: ${EFFECTS.map((item) => item.id).join(", ")}`);
    }

    return effect;
}

/** Why "Face on top" is nothing for this clip, or null. */
export const noGameOf = ({ input }: ClipState): string | null =>
    noGameIn({ facts: input.facts, ...input.scenes, known: input.context.streamer?.scenes });

function proposalOf({ file }: ClipState, id: string): Proposal {
    const proposal = file.proposals.find((item) => item.id === id);

    if (!proposal) {
        throw new Error(`No proposal ${id} in this clip`);
    }

    return proposal;
}

const without = (tuned: readonly TunedEntry[], proposal: Proposal) =>
    tuned.filter((entry) => !sameMoment(momentOfEntry(entry), proposal));

/** Accepted proposals that are placed on the layout, and so have to follow it. */
const onLayout = (proposals: readonly Proposal[]) =>
    proposals.filter(
        (item) => item.state === "accepted" && !isLayout(item.effect) && !item.changedInEditor && !item.apart
    );

/** One proposal with other values. It is in the edit afterwards, also when it only was a proposal before. */
export function planTune(
    state: ClipState,
    id: string,
    values: ParamValues,
    { replace = false, reset = false }: { replace?: boolean; reset?: boolean } = {}
): Plan {
    const proposal = proposalOf(state, id);
    const effect = effectOf(proposal.effect);

    if (proposal.apart) {
        throw new TakenApart(proposal);
    }

    if (proposal.changedInEditor && !replace) {
        throw new ChangedInEditor(proposal);
    }

    const known = state.file.tuned ?? [];
    const entry = known.find((item) => sameMoment(momentOfEntry(item), proposal));
    const own = reset ? {} : mergeValues(entry?.values, checkValues(effect.params ?? [], values, proposal.options));
    const next: TunedEntry = {
        effect: effect.id,
        momentSec: entry?.momentSec ?? momentOf(proposal),
        values: own,
        ...(entry?.added ? { added: true } : {}),
    };
    const keep = Object.keys(own).length > 0 || next.added;
    const tuned = [...without(known, proposal), ...(keep ? [next] : [])];
    const proposals = state.file.proposals.map(
        (item): Proposal =>
            item.id === id ? { ...item, state: "accepted", tuned: undefined, changedInEditor: undefined } : item
    );
    const changed = withFile(state, { tuned, proposals });
    const refresh = new Set([id, ...(isLayout(effect.id) ? onLayout(proposals).map((item) => item.id) : [])]);
    const stage = setStage({ ...changed.input, refresh });
    const answer = stage.one(effect, next);

    if ("refused" in answer) {
        throw new Error(`"${effect.title}" cannot be like that: ${answer.refused}`);
    }

    // A warning has nothing that could stand in the edit, so it stays in the list as the person left it.
    if (answer.ops.length === 0) {
        const told: Proposal = { ...answer, id, state: "proposed" };
        const after = { ...changed.file, proposals: mergeById(proposals, [told]) };
        return planBetween(state, after, effect.title);
    }

    const others = proposals.filter((item) => item.state === "accepted" && item.id !== id);
    const decided = decidedNow(stage, { ...changed.input, refresh });
    const now = decided.find((item) => item.id === id);

    if (now) {
        mayStand(now, others, { textsMayMeet: true });
    }

    const tunedFile = { ...changed.file, proposals: mergeById(proposals, decided) };
    // Other letters for a hidden word stand in the captions.
    const after = isBleep(proposal) ? withFollowers(state, withFile(changed, tunedFile)) : tunedFile;
    return planBetween(state, after, `${effect.title}${reset ? ", as it was" : ""}`);
}

/** An effect at the second that a person chose. */
export function planAdd(state: ClipState, effectId: string, atSec: number, values: ParamValues = {}): Plan {
    const effect = effectOf(effectId);
    const own = mergeValues(undefined, checkValues(effect.params, values));
    const entry: TunedEntry = { effect: effect.id, momentSec: atSec, values: own, added: true };
    const answer = setStage(state.input).one(effect, entry);

    if ("refused" in answer) {
        throw new Error(`"${effect.title}" cannot stand there: ${answer.refused}`);
    }

    const there = state.file.proposals.find((item) => sameMoment(item, answer));

    if (there?.state === "accepted") {
        throw new Error(`"${effect.title}" stands there already`);
    }

    const added: Proposal = { ...answer, state: "accepted", byHand: true };
    const others = state.file.proposals.filter((item) => item !== there);
    mayStand(
        added,
        others.filter((item) => item.state === "accepted"),
        { textsMayMeet: true }
    );
    const file = {
        ...state.file,
        tuned: [...without(state.file.tuned ?? [], added), { ...entry, momentSec: momentOf(added) }],
        proposals: [...others, added],
    };
    return planBetween(state, file, effect.title);
}

/** The clip with an effect that it may not have, for a picture of it. A clip that has it there already stays as it is. */
export function planSeen(
    state: ClipState,
    { effect, atSec, values }: { effect: string; atSec: number; values?: ParamValues }
): { plan: Plan | null; proposal: Proposal } {
    const { id } = effectOf(effect);
    const there = state.file.proposals.find(
        (item) => item.effect === id && item.state === "accepted" && covers(item, atSec)
    );

    if (there) {
        return { plan: values && !there.apart ? planTune(state, there.id, values) : null, proposal: there };
    }

    const plan = planAdd(state, id, atSec, values);
    const added = plan.add.find((item) => item.effect === id);

    if (!added) {
        throw new Error(`"${titleOf(id)}" cannot stand there.`);
    }

    return { plan, proposal: added };
}

const hasOwnList = (id: string) => EFFECTS.some((effect) => effect.id === id && effect.hasOwnList);

/** Which effects a part of the look decides about. The mode decides about everything that is no layout. */
const GOVERNS: Record<Exclude<keyof ClipLook, "audience">, (effect: string) => boolean> = {
    layout: isLayout,
    zooms: (effect) => ZOOM_EFFECTS.has(effect),
    chat: (effect) => CHAT_EFFECTS.has(effect),
    captions: (effect) => CAPTION_EFFECTS.has(effect),
    // Which words are hidden is a question of who may watch, and never of how freely the director works.
    mode: (effect) => !isLayout(effect) && !hasOwnList(effect),
};

/** How many of what it governs a switch puts into the clip by itself. */
function mostFor(part: keyof ClipLook, look: ClipLook): number {
    return part === "zooms" || part === "chat" ? amountOf(look, part) : Number.POSITIVE_INFINITY;
}

/** What nobody touched may go when a switch or a condition says so. What a person made his own stays. */
const untouched = (item: Proposal) => !item.tuned && !item.byHand && !item.changedInEditor && !item.apart;

/**
 * The clip after its governed effects were decided anew: the ones that nobody touched go out, the director is asked
 * again, and what it now finds goes in.
 */
function planAnew(
    state: ClipState,
    changed: ClipState,
    parts: ReadonlyArray<{
        governs: (effect: string) => boolean;
        take: (open: Proposal[]) => Proposal[];
        /** A person has asked for these effects, so they go before the others. */
        asks: boolean;
    }>,
    say: string,
    /** Accepted proposals that a person made his own and that have to follow the change all the same. */
    also: (item: Proposal) => boolean = () => false
): Plan {
    const governed = (item: Proposal) => parts.some((part) => part.governs(item.effect));
    const open = changed.file.proposals.map(
        (item): Proposal =>
            item.state === "accepted" && governed(item) && untouched(item) ? { ...item, state: "proposed" } : item
    );
    const prefer = (effect: string) => parts.some((part) => part.asks && part.governs(effect));
    const first = propose({ ...withFile(changed, { proposals: open }).input, prefer });
    const taken = parts.flatMap((part) =>
        part.take(first.filter((item) => item.state === "proposed" && item.ops.length > 0 && part.governs(item.effect)))
    );
    const accepted = first.map((item): Proposal => (taken.includes(item) ? { ...item, state: "accepted" } : item));
    const settled = withFile(changed, { proposals: accepted });
    const follow = accepted.filter((item) => item.state === "accepted" && also(item));
    const refresh = new Set([...onLayout(accepted), ...follow].map((item) => item.id));
    const input = { ...settled.input, refresh };
    const decided = decidedNow(setStage(input), input);
    return planBetween(state, { ...settled.file, proposals: mergeById(accepted, decided) }, say);
}

const LOOK_NAMES: Record<Exclude<keyof ClipLook, "audience">, string> = {
    layout: "Layout",
    zooms: "Zooms",
    chat: "Chat",
    captions: "Captions",
    mode: "Automatic mode",
};

/** Why a layout with his face cannot be made: the scan saw no camera, and no face is large enough to stand alone. */
const NO_CAMERA = "No camera was found in this clip. Show the app where it is.";

/** Why nothing would change when this layout is chosen, or null. It only looks, so a window can ask for each choice. */
export function whyNoFace({ input, look }: ClipState, layout: ClipLook["layout"]): string | null {
    const stage = setStage({ ...input, look: { ...look, layout } });
    return stage.layout.every(({ kind }) => kind === "source") ? NO_CAMERA : null;
}

/** What the picture of his face alone cannot show at a second, in words for a person, or null. */
export function noHeadAt({ input }: ClipState, atSec: number): string | null {
    const { facts, scenes } = setStage(input);
    const scene = scenes.find(({ fromSec, toSec }) => atSec >= fromSec && atSec < toSec) ?? scenes.at(-1);
    return scene && isSeenAt(facts, scene.boxes, atSec) ? null : "No head is seen here.";
}

/**
 * One or more of the big switches. The one of the captions says "off", so none may stay, also not the ones that a person
 * gave a style: they rest as an idea with all of his values. Lines that he wrote over by hand, and a layout whose parts he
 * moved in the editor, go only with `replace`. A zoom or a message that he made his own stays, and a sentence says so.
 */
export function planLook(state: ClipState, { audience, ...change }: Partial<ClipLook>, { replace = false } = {}): Plan {
    if (audience) {
        const others = Object.keys(change).length > 0 ? planLook(state, change, { replace }) : null;
        const plan = planAudience(others ? withFile(state, others.file) : state, audience);
        return others ? planBetween(state, plan.file, `${others.say}, ${plan.say}`) : plan;
    }

    const noGame = change.layout === "steady" ? noGameOf(state) : null;

    if (noGame) {
        throw new Error(noGame);
    }

    const apart = change.layout && apartLayout(state);

    if (apart) {
        throw new TakenApart(apart);
    }

    const isResting = (item: Proposal) =>
        item.state === "accepted" &&
        ((change.captions === false && CAPTION_EFFECTS.has(item.effect)) ||
            (change.layout !== undefined && isLayout(item.effect) && item.changedInEditor === true));
    const resting = state.file.proposals.filter(isResting);
    const partedCaptions = resting.find((item) => item.apart);
    const written = resting.find((item) => item.changedInEditor);

    if (partedCaptions) {
        throw new TakenApart(partedCaptions);
    }

    if (written && !replace) {
        throw new ChangedInEditor(written);
    }

    const look = { ...state.look, ...change };
    // Who chooses a layout for the clip means all of it, so a layout that was chosen for a scene before gives way. The
    // frames that he drew stay: they say where the camera stands and not how the clip is built.
    const scenes = change.layout &&
        state.file.scenes && {
            ...state.file.scenes,
            choices: state.file.scenes.choices.map((choice) => ({ ...choice, layout: undefined })),
        };
    const changed = withFile(state, {
        look: { ...state.file.look, ...change },
        ...(scenes ? { scenes } : {}),
        proposals: state.file.proposals.map(
            (item): Proposal => (isResting(item) ? { ...item, state: "proposed", changedInEditor: undefined } : item)
        ),
    });
    const named = (["layout", "zooms", "chat", "captions", "mode"] as const).filter(
        (part) => change[part] !== undefined
    );
    const parts = named.map((part) => ({
        governs: GOVERNS[part],
        asks: part !== "mode",
        take: (open: Proposal[]) =>
            part === "mode"
                ? worthTaking(open, { look })
                : [...open].sort((a, b) => b.score - a.score).slice(0, mostFor(part, look)),
    }));
    const plan = planAnew(state, changed, parts, named.map((part) => LOOK_NAMES[part]).join(", "));
    const needsFace = change.layout !== undefined && change.layout !== "whole";
    const isArranged = plan.file.proposals.some(
        ({ effect, state: is }) => is === "accepted" && isLayout(effect) && effect !== wholePicture.id
    );

    // Without a layout the wide picture would stay, and the choice would look like a click that did nothing.
    if (needsFace && !isArranged) {
        throw new Error(NO_CAMERA);
    }

    const stays = plan.file.proposals.filter(
        (item) =>
            item.state === "accepted" &&
            !untouched(item) &&
            (["zooms", "chat"] as const).some((part) => change[part] === "none" && GOVERNS[part](item.effect))
    );
    const titles = [...new Set(stays.map((item) => `"${effectOf(item.effect).title}"`))].join(", ");
    return stays.length > 0
        ? { ...plan, warnings: [`${titles} ${stays.length === 1 ? "stays" : "stay"}, because you made it your own.`] }
        : plan;
}

/**
 * Other boxes, layouts or borders for the scenes of the clip. Every layout is worked out anew from them. `isChosen`: a
 * person named a layout, so one that he added by hand before gives way to it, and keeps only its controls.
 */
export function planScenes(
    state: ClipState,
    scenes: ClipScenes,
    { say, replace = false, isChosen = false }: { say: string; replace?: boolean; isChosen?: boolean }
): Plan {
    const apart = apartLayout(state);

    // Another layout would cover what he took apart, so it takes his elements out first.
    if (apart) {
        throw new TakenApart(apart);
    }

    const byHand = state.file.proposals.find(
        (item) => isLayout(item.effect) && item.state === "accepted" && item.changedInEditor
    );

    if (byHand && !replace) {
        throw new ChangedInEditor(byHand);
    }

    // Whoever chooses a layout wants one, also when he dropped it before.
    const proposals = state.file.proposals.map(
        (item): Proposal =>
            isLayout(item.effect) && (isChosen || item.state === "dropped" || item.changedInEditor)
                ? { ...item, state: "proposed", changedInEditor: undefined, ...(isChosen ? { byHand: undefined } : {}) }
                : item
    );
    // The whole picture has no place beside a layout, so nothing of it stays that could bring it back.
    const tuned = isChosen
        ? state.file.tuned
              ?.filter(({ effect }) => effect !== wholePicture.id)
              .map((entry) => (isLayout(entry.effect) ? { ...entry, added: undefined } : entry))
        : state.file.tuned;
    return planAnew(
        state,
        withFile(state, { scenes, proposals, tuned }),
        [{ governs: isLayout, take: (open) => open, asks: true }],
        say,
        (item) => isLayout(item.effect)
    );
}

/** Other numbers for the condition of an effect: it comes at exactly the moments where it holds now. */
export function planWhen(state: ClipState, effectId: string, values: ParamValues): Plan {
    const effect = effectOf(effectId);
    const own = mergeValues(state.file.when?.[effectId], checkValues(effect.numbers, values));
    const changed = withFile(state, { when: { ...state.file.when, [effectId]: own } });
    return planAnew(
        state,
        changed,
        [{ governs: (id) => id === effectId, take: (open) => open, asks: true }],
        `When ${effect.title} comes`
    );
}

export interface WhenAnswer {
    when: NonNullable<EffectReport["when"]>;
    moments: EffectReport["moments"];
}

/** Where an effect would come with these numbers. Nothing is written. */
export function tryWhen(state: ClipState, effectId: string, values: ParamValues): WhenAnswer {
    const effect = effectOf(effectId);
    const own = mergeValues(state.file.when?.[effectId], checkValues(effect.numbers, values));
    const changed = withFile(state, { when: { ...state.file.when, [effectId]: own } });
    const stage = setStage(changed.input);
    return {
        when: whenOf(effect, stage),
        moments: whereItComes(effect, stage).map(({ moment, state: how, why }) => ({
            fromSec: moment.fromSec,
            toSec: moment.toSec,
            peakSec: moment.peakSec,
            score: moment.score,
            say: moment.say,
            came: how === "came",
            why,
        })),
    };
}

export interface Changed {
    file: ProposalsFile;
    warnings: string[];
}

/** Plans on the newest state, writes the plan as one change, and asks the director for the rest. */
export const change = (movie: string, plan: (state: ClipState) => Plan, trust?: Trust): Promise<Changed> =>
    onClip(movie, async () => {
        const state = await openClip(movie, trust);
        const { warnings } = await commit(state, plan(state));
        return { file: refreshList(await openClip(movie, trust)), warnings };
    });

/** Every effect of the clip with the reason why it came or not. */
export async function explainClip(movie: string, effect?: string): Promise<EffectReport[]> {
    return explain((await openClip(movie)).input, effect && effectOf(effect).id);
}
