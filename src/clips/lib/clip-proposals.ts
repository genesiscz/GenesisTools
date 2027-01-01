import { fights } from "./claims";
import { clipOfMovie } from "./clip";
import { onClip } from "./clip-line";
import { type ClipState, commit, openClip, refreshList, type Trust, withFile } from "./clip-state";
import { EFFECTS, forgetDrop, isLayout, learn } from "./director";
import { layoutsUnder, named } from "./director-rules";
import type { Proposal, ProposalsFile } from "./proposals";
import { readProposals, saveProposals } from "./proposals";
import { changeStreamerMemory } from "./streamer-memory";
import { ChangedInEditor, TakenApart } from "./theirs";
import { leavesTrace, leavesWholeTrace } from "./trace";
import { choose, ownOps, parseChoice } from "./variants";

export { movieOf, viewersOf } from "./clip-context";

/**
 * The proposals, and the guards that need no click (private data on screen) written into the edit. Each does so once:
 * after `tools recorder undo` it stays open and is not applied again.
 */
export const proposeAndGuard = (movie: string, trust: Trust = {}): Promise<ProposalsFile> =>
    onClip(movie, () => guardNow(movie, trust));

async function guardNow(movie: string, trust: Trust): Promise<ProposalsFile> {
    const file = await proposeForMovie(movie, undefined, trust);
    const own = new Set(EFFECTS.filter((effect) => effect.acceptsItself).map((effect) => effect.id));
    const ids = file.proposals
        .filter((item) => own.has(item.effect) && item.state === "proposed" && !item.byItself)
        .map((item) => item.id);

    if (ids.length === 0) {
        return file;
    }

    const answer = await acceptProposals(movie, ids, trust);
    return saveProposals({
        ...answer.file,
        proposals: answer.file.proposals.map((item) => (ids.includes(item.id) ? { ...item, byItself: true } : item)),
    });
}

/** Reads the facts and the edit again and saves the list. Nothing in the edit changes. */
export const proposeForMovie = (
    movie: string,
    change?: (proposals: Proposal[]) => Proposal[],
    trust: Trust = {}
): Promise<ProposalsFile> => onClip(movie, () => proposeNow(movie, change, trust));

async function proposeNow(
    movie: string,
    change: ((proposals: Proposal[]) => Proposal[]) | undefined,
    trust: Trust
): Promise<ProposalsFile> {
    const state = await openClip(movie, trust);

    if (!change) {
        return refreshList(state);
    }

    const file = { ...state.file, proposals: change(state.file.proposals) };
    return refreshList({ ...state, file, input: { ...state.input, previous: file.proposals } });
}

function pick(file: ProposalsFile, names: readonly string[]): Proposal[] {
    const chosen = [...new Set(names)].map((name) => {
        const whole = file.proposals.find((item) => item.id === name);
        const { id, variant } = whole ? { id: name, variant: null } : parseChoice(name);
        const proposal = whole ?? file.proposals.find((item) => item.id === id);

        if (!proposal) {
            const open = file.proposals.filter((item) => item.state === "proposed").map((item) => item.id);
            throw new Error(`No proposal ${id}. Open ones: ${open.join(", ") || "none"}`);
        }

        return choose(proposal, variant);
    });
    const twice = chosen.find((item, index) => chosen.slice(0, index).some((early) => early.id === item.id));

    if (twice) {
        throw new Error(`Take one version of ${twice.id} at a time`);
    }

    return chosen;
}

/**
 * The clip as it is now, with the ideas that a person saw when he answered. The list is worked out anew at this moment and
 * can come out without one of them, because another idea took its place; what he looked at is still his to take.
 */
async function answeredState(movie: string, names: readonly string[], trust: Trust = {}): Promise<ClipState> {
    const seen = readProposals(movie)?.proposals ?? [];
    await proposeForMovie(movie, undefined, trust);
    const state = await openClip(movie, trust);
    const there = new Set(state.file.proposals.map((item) => item.id));
    const wanted = new Set(names.flatMap((name) => [name, parseChoice(name).id]));
    const kept = seen.filter((item) => item.state === "proposed" && wanted.has(item.id) && !there.has(item.id));
    return kept.length > 0 ? withFile(state, { proposals: [...state.file.proposals, ...kept] }) : state;
}

export interface Answered {
    file: ProposalsFile;
    changed: Proposal[];
    /** Proposals that were in this state before. */
    unchanged: Proposal[];
    /** False when the clip names no streamer, so there is nobody to remember the answer for. */
    learned: boolean;
    warnings: string[];
}

function remember(movie: string, proposals: readonly Proposal[], answer: "accepted" | "dropped"): boolean {
    const slug = clipOfMovie(movie)?.streamer;
    const guards = new Set(EFFECTS.filter((effect) => effect.guard).map((effect) => effect.id));
    const effects = proposals.filter((proposal) => !guards.has(proposal.effect));

    if (!slug || effects.length === 0) {
        return false;
    }

    changeStreamerMemory(slug, (now) => effects.reduce((memory, item) => learn(memory, item.effect, answer), now));
    return true;
}

const titleOf = (id: string) => EFFECTS.find((effect) => effect.id === id)?.title ?? id;
/** What a step is called in the menu. */
export const stepName = (proposals: readonly Proposal[]) =>
    proposals.length === 1 ? titleOf(proposals[0].effect) : `${proposals.length} effects`;

/**
 * Throws when a proposal draws nothing or takes the place of one that stands in the clip. What a person changes keeps
 * off the other texts where it can, and he is not refused where it cannot.
 */
export function mayStand(
    proposal: Proposal,
    others: readonly Proposal[],
    { textsMayMeet = false }: { textsMayMeet?: boolean } = {}
): void {
    if (proposal.ops.length === 0) {
        throw new Error(`${named(proposal)} is a warning and has nothing to draw. Drop it when you have read it.`);
    }

    const enemy = others.find((other) => fights(other, proposal, { textsMayMeet }));

    if (enemy) {
        throw new Error(
            `${named(proposal)} and ${named(enemy)} change the same thing at the same time. Take one of them.`
        );
    }
}

/** `replace`: another version goes over what a person changed in the editor. */
type Accepting = Trust & { by?: "person" | "prepare"; replace?: boolean };

/**
 * Writes the operations of the proposals into the clip's edit as one change, so one undo of the recorder takes them
 * back. Only a person's answer teaches the streamer's memory; `prepare` accepts what is on by default.
 */
export const acceptProposals = (movie: string, ids: readonly string[], how: Accepting = {}): Promise<Answered> =>
    onClip(movie, () => acceptNow(movie, ids, how));

async function acceptNow(
    movie: string,
    ids: readonly string[],
    { by = "person", words, replace = false }: Accepting
): Promise<Answered> {
    const state = await answeredState(movie, ids, { words });
    const before = state.file.proposals;
    const chosen = pick(state.file, ids);
    /** What stands in the edit now, for a proposal that is taken in another version. */
    const earlier = (proposal: Proposal) =>
        before.find(
            (item) => item.id === proposal.id && item.state === "accepted" && item.variant !== proposal.variant
        );
    const asked = chosen.filter((proposal) => proposal.state !== "accepted" || earlier(proposal));

    for (const proposal of asked) {
        const was = earlier(proposal);

        // Another version would be written over what a person made of this one.
        if (was?.apart) {
            throw new TakenApart(was);
        }

        if (was?.changedInEditor && !replace) {
            throw new ChangedInEditor(was);
        }
    }

    for (const [index, proposal] of asked.entries()) {
        const accepted = before.filter((item) => item.state === "accepted" && item.id !== proposal.id);
        mayStand(proposal, [...accepted, ...asked.slice(0, index)]);
    }

    const stands = [...before.filter((item) => item.state === "accepted"), ...asked];
    // `prepare` leaves a layout out on purpose when it is not sure of it.
    const under = by === "person" ? layoutsUnder(before, asked) : [];
    const fresh = [...under.filter((layout) => !stands.some((other) => fights(other, layout))), ...asked];

    // A run that died between the edit and the list left the operations in the edit; they are not written twice.
    const missing = fresh.filter(
        (proposal) =>
            !(earlier(proposal)
                ? leavesWholeTrace(proposal.ops, state.edit)
                : leavesTrace(ownOps(proposal), state.edit))
    );
    const { warnings } = await commit(state, {
        remove: missing.flatMap((proposal) => earlier(proposal) ?? []),
        add: missing,
        say: stepName(asked),
        file: {
            ...state.file,
            proposals: before.map((item) => {
                const taken = fresh.find((proposal) => proposal.id === item.id);
                return taken ? { ...taken, state: "accepted" } : item;
            }),
        },
    });
    // Nobody was asked about the layout, so it teaches nothing.
    const answered = asked.filter((proposal) => !earlier(proposal));
    const learned = by === "person" && remember(movie, answered, "accepted");
    const file = await proposeForMovie(movie, undefined, { words });
    const waiting = file.proposals.find((item) => isLayout(item.effect) && item.state === "proposed");

    if (waiting && fresh.some((proposal) => !isLayout(proposal.effect))) {
        warnings.push(
            `The texts and zooms are placed for the layout "${titleOf(waiting.effect)}", which is not accepted yet.`
        );
    }

    return {
        file,
        changed: fresh.map((item) => ({ ...item, state: "accepted" })),
        unchanged: chosen.filter((item) => !fresh.includes(item)),
        learned,
        warnings,
    };
}

/** Puts proposals into another state than accepted. One that stands in the edit goes out of it, as one change. */
async function putAside(movie: string, ids: readonly string[], to: "dropped" | "proposed"): Promise<Answered> {
    const state = await answeredState(movie, ids);
    const chosen = pick(state.file, ids);
    const fresh = chosen.filter((proposal) => proposal.state !== to);
    const apart = fresh.find((proposal) => proposal.apart);

    if (apart) {
        throw new TakenApart(apart);
    }

    const moved = new Set(fresh.map((proposal) => proposal.id));
    const reopened = fresh.filter((proposal) => proposal.state === "dropped");
    const slug = clipOfMovie(movie)?.streamer;

    if (to === "proposed" && slug && reopened.length > 0) {
        changeStreamerMemory(slug, (now) => reopened.reduce((memory, item) => forgetDrop(memory, item.effect), now));
    }

    const learned = to === "dropped" ? remember(movie, fresh, "dropped") : Boolean(slug) && reopened.length > 0;
    const { warnings } = await commit(state, {
        remove: fresh.filter((proposal) => proposal.state === "accepted"),
        add: [],
        say: `Take Out ${stepName(fresh)}`,
        file: {
            ...state.file,
            // A thing that a person had put there himself is gone when he takes it out.
            tuned: state.file.tuned?.filter(
                (entry) => !(entry.added && fresh.some((item) => item.byHand && item.momentSec === entry.momentSec))
            ),
            proposals: state.file.proposals
                .filter((item) => !(moved.has(item.id) && item.byHand))
                .map((item) => (moved.has(item.id) ? { ...item, state: to, changedInEditor: undefined } : item)),
        },
    });
    return {
        file: await proposeForMovie(movie),
        changed: fresh.map((item) => ({ ...item, state: to })),
        unchanged: chosen.filter((item) => !fresh.includes(item)),
        learned,
        warnings,
    };
}

/** Marks proposals as dropped, and takes an accepted one out of the edit. It does not come back for this clip. */
export const dropProposals = (movie: string, ids: readonly string[]) =>
    onClip(movie, () => putAside(movie, ids, "dropped"));

/** Opens proposals again: a drop is forgotten, and an accepted one goes out of the edit. */
export const reopenProposals = (movie: string, ids: readonly string[]) =>
    onClip(movie, () => putAside(movie, ids, "proposed"));
