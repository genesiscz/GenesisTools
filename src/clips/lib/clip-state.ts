import { computeEdit, editPathOf, openProject, readUndoJournal } from "@app/recorder/lib/edit";
import { applyEdit, redoLastEdit, undoLastEdit } from "@app/recorder/lib/movie-client";
import { SafeJSON } from "@genesiscz/utils/json";
import type { EditOp, EditProject } from "@genesiscz/utils/recording-editor/project";
import { soundsHidden } from "./audience/hidden-spans";
import { isBleep } from "./audience/rude-words";
import { ensureTakes } from "./audience/voice-takes";
import { captionsReplaced } from "./captions-standing";
import { LAYOUT_LAYERS } from "./claims";
import { type Clip, clipOfMovie, movieBehind } from "./clip";
import { contextOf } from "./clip-context";
import { CLIP_FORMAT } from "./clip-format";
import { mustHoldClip, onClip } from "./clip-line";
import { editMark, editMarks, MOST_STEPS, type Step, saveSteps, standingStep, stepNames } from "./clip-steps";
import { clockAfter, clockAfterTrim, clockUnder, withoutClock } from "./clock";
import { EFFECTS, isLayout, type ProposeInput, propose, reopenUndone } from "./director";
import { madeItems, removeOps, standsUnclaimed, takeState } from "./edit-takes";
import { effectsAlways, effectsOff } from "./effect-settings";
import { type FactsFile, readFacts } from "./facts";
import type { ClipLook } from "./look";
import { NotScanned } from "./not-scanned";
import { writtenByHand } from "./place-text";
import { type Proposal, type ProposalsFile, readProposals, saveProposals } from "./proposals";
import { scenesFor, withOwn } from "./scenes/for-format";
import { madeAfterSplits, seamOps } from "./seams";
import { ensureSounds } from "./sounds";
import { stepWords } from "./step-words";
import { chosenFor, lookFor } from "./taste";
import { saveWholeEdit } from "./whole-edit";

export { editMark, editMarks, readSteps, saveSteps, standingStep, stepNames } from "./clip-steps";

/**
 * One clip while a person works on it: its edit, its proposals, and every step that the tool made. The edit belongs to
 * the recorder's editor, which has its own undo, so each time the two are compared before anything else happens.
 */

export interface Trust {
    /**
     * False hides the words from the director. A silence that a model did not hear is no silence, so nothing that
     * nobody looked at may be built on words that a model heard.
     */
    words?: boolean;
}

/** What a shape starts with until somebody chooses something else there. */
type HomeChoices = Pick<ProposalsFile, "scenes" | "look" | "when" | "proposals" | "made" | "audience">;

export interface ClipState {
    movie: string;
    clip: Clip | null;
    edit: EditProject;
    file: ProposalsFile;
    look: ClipLook;
    input: ProposeInput;
    /** For a clip in another shape: what was chosen in the clip's own one. */
    own?: HomeChoices;
}

/**
 * The saved list as the edit shows it. After an undo or a redo it is the list of that step. A proposal that a person
 * changed in the editor says so, and one that is not there any more is open again.
 */
export function reconciled(movie: string, edit: EditProject): ProposalsFile {
    const newest = readProposals(movie) ?? { version: 1, movie, proposals: [] };
    const { index, steps } = standingStep(movie, edit);

    if (index >= 0 && steps[index].edit !== newest.edit) {
        return keepAnswers(steps[index].file, newest);
    }

    const saved = index >= 0 ? newest : listBefore({ movie, edit, newest, steps });
    const made = saved.made ?? {};
    const known = saved.proposals.map((item): Proposal => {
        const items = made[item.id];

        if (item.apart) {
            return item;
        }

        if (item.state !== "accepted" || !items || items.length === 0) {
            return reopenUndone([item], edit)[0];
        }

        const state = takeState({ proposal: item, items }, edit);
        const { changedInEditor: before, ...plain } = item;
        // Once a person had his hands on it, it stays his: a change of order has no trace in the items.
        return state === "gone"
            ? { ...plain, state: "proposed" }
            : { ...plain, ...(state === "changed" || before ? { changedInEditor: true } : {}) };
    });
    return withLostOnes(
        { ...saved, proposals: known, ...(saved.clock ? { clock: clockUnder(saved.clock, edit) } : {}) },
        edit
    );
}

/**
 * The list that a change in the editor was made on. After an undo there the newest list is of a later step than the edit. A
 * layout that had come back with the undo then counted as switched off, and the next one was put beside it.
 */
function listBefore({
    movie,
    edit,
    newest,
    steps,
}: {
    movie: string;
    edit: EditProject;
    newest: ProposalsFile;
    steps: readonly Step[];
}): ProposalsFile {
    for (const { before } of undoOf(movie, edit).toReversed()) {
        const marks = editMarks(before);

        if (newest.edit !== undefined && marks.includes(newest.edit)) {
            return newest;
        }

        const step = steps.findLast((one) => marks.includes(one.edit));

        if (step) {
            return keepAnswers(step.file, newest);
        }
    }

    return newest;
}

/** Two answers at once lost one of the two until 2026-12-28: its texts and layers stood in the edit, and the list said "open". */
function withLostOnes(file: ProposalsFile, edit: EditProject): ProposalsFile {
    const made = { ...file.made };
    const accepted = file.proposals.filter((item) => item.state === "accepted");
    const lost = new Set<string>();

    for (const item of file.proposals.filter(({ state }) => state === "proposed")) {
        const items = standsUnclaimed(item, accepted, made, edit);

        if (items) {
            made[item.id] = items;
            accepted.push(item);
            lost.add(item.id);
        }
    }

    return lost.size === 0
        ? file
        : {
              ...file,
              made,
              proposals: file.proposals.map((item) => (lost.has(item.id) ? { ...item, state: "accepted" } : item)),
          };
}

/** An undo of the edit takes no answer back that never touched the edit: what was dropped stays dropped. */
export function keepAnswers(then: ProposalsFile, now: ProposalsFile): ProposalsFile {
    const dropped = new Set(now.proposals.filter((item) => item.state === "dropped").map((item) => item.id));
    return {
        ...then,
        proposals: then.proposals.map((item) =>
            item.state === "proposed" && dropped.has(item.id) ? { ...item, state: "dropped" } : item
        ),
    };
}

/** `movie`: the movie of a clip, or its edit in another shape (paths.ts). The words and facts are the clip's in every shape. */
export async function openClip(movie: string, trust: Trust = {}): Promise<ClipState> {
    const facts = scanned(movie);
    const edit = (await openProject(movie)).project;
    return stateOf({ movie, edit, file: reconciled(movie, edit), facts }, trust);
}

function scanned(movie: string): FactsFile {
    const source = movieBehind(movie);
    const facts = readFacts(source);

    if (!facts) {
        throw new NotScanned(source);
    }

    return facts;
}

/** The state of a clip with this edit and this list. Nothing of the two is read from the disk. */
export async function stateOf(
    {
        movie,
        edit,
        file,
        facts: found = scanned(movie),
    }: Pick<ClipState, "movie" | "edit" | "file"> & { facts?: FactsFile },
    { words = true }: Trust = {}
): Promise<ClipState> {
    const source = movieBehind(movie);
    const facts = words ? found : { ...found, facts: found.facts.filter((fact) => fact.kind !== "word") };
    const clip = clipOfMovie(movie) ?? null;
    const context = await contextOf(source, clip, edit);
    const own = source === movie ? undefined : readProposals(source);
    // Only now does every accepted effect say which texts are its own: a plan accepts some that nobody has written yet.
    const byHand = writtenByHand(edit, file, context.canvas);
    return stateWith({ movie, clip, edit, facts, context: { ...context, byHand }, file, own });
}

function stateWith(parts: {
    movie: string;
    clip: Clip | null;
    edit: EditProject;
    facts: ProposeInput["facts"];
    context: ProposeInput["context"];
    file: ProposalsFile;
    own?: HomeChoices;
}): ClipState {
    const { movie, clip, edit, facts, context, file, own: home } = parts;
    const { format = CLIP_FORMAT } = context;
    const start = home?.scenes && scenesFor(format, home.scenes, facts);
    const streamer = clip?.streamer ?? null;
    // Its layouts are made for its own shape; every other switch means the clip.
    const { layout: _layout, ...switches } = home?.look ?? {};
    const look = { ...lookFor(streamer), ...switches, ...file.look };
    const own = new Map<string, ReturnType<typeof chosenFor>>();
    return {
        movie,
        clip,
        edit,
        file,
        look,
        own: home,
        input: {
            facts,
            // What is hidden in the voice is the clip's, also in another shape.
            context: {
                ...context,
                ...soundsHidden(context, home ?? file, facts),
                ...(start ? { likes: start.likes } : {}),
            },
            off: effectsOff(EFFECTS),
            always: effectsAlways(),
            previous: file.proposals,
            tuned: file.tuned ?? [],
            scenes: start ? withOwn(start.scenes, file.scenes) : file.scenes,
            look,
            isLayoutAsked: file.look?.layout !== undefined,
            // An effect is asked many times in one run, and each answer reads two files.
            chosen: (effect) => {
                const known = own.get(effect) ?? [
                    ...chosenFor(effect, streamer),
                    file.when?.[effect] ?? home?.when?.[effect] ?? {},
                    ...(isBleep({ effect }) ? [(home ?? file).audience?.how ?? {}] : []),
                ];
                own.set(effect, known);
                return known;
            },
        },
    };
}

/** The same clip with another list, switch or value, before anything of it is written. */
export const withFile = (state: ClipState, change: Partial<ProposalsFile>): ClipState =>
    stateWith({
        movie: state.movie,
        clip: state.clip,
        edit: state.edit,
        facts: state.input.facts,
        context: state.input.context,
        own: state.own,
        file: { ...state.file, ...change },
    });

/** A layout that comes after a card would cover it, so the cards that stand in the edit go on top again. */
function cardsOnTop(proposals: readonly Proposal[], edit: EditProject): EditOp[] {
    const laysOut = proposals.some((proposal) =>
        proposal.ops.some((op) => op.op === "layerAdd" && LAYOUT_LAYERS.has(op.name ?? ""))
    );
    return laysOut
        ? (edit.layers?.media ?? [])
              .filter((layer) => layer.source === "movie" && !LAYOUT_LAYERS.has(layer.name ?? ""))
              .map((layer): EditOp => ({ op: "layerMove", id: layer.id, to: "top" }))
        : [];
}

/** A change of the clip that nobody has written yet: a still can show it, and `commit` makes it one step. */
export interface Plan {
    /** Accepted proposals, as they stand in the edit, that go out. */
    remove: readonly Proposal[];
    add: readonly Proposal[];
    /** The list after the change. */
    file: ProposalsFile;
    say: string;
    /** Operations of the same step that belong to no proposal, such as a correction of a word. Written first. */
    before?: readonly EditOp[];
    /** What did not change with it, in a sentence for a person. */
    warnings?: readonly string[];
}

export function planOps({ edit, file }: ClipState, { remove, add, before = [] }: Plan): EditOp[] {
    const out = remove.flatMap((proposal) => removeOps(proposal, file.made?.[proposal.id], edit));
    const gone = new Set(out.flatMap((op) => (op.op === "layerRemove" ? [op.id] : [])));
    const top = cardsOnTop(add, edit).filter((op) => op.op !== "layerMove" || !gone.has(op.id));
    const removed = new Set(out.flatMap((op) => (op.op === "untext" ? [op.id] : [])));
    const twice = captionsReplaced(
        edit,
        add.flatMap((proposal) => proposal.ops)
    ).filter((op) => op.op !== "untext" || !removed.has(op.id));
    return [
        ...before,
        ...out,
        ...twice,
        ...withoutClock(remove, file.clock ?? [], edit),
        ...[...add]
            .sort((a, b) => Number(isLayout(b.effect)) - Number(isLayout(a.effect)))
            .flatMap((proposal) => proposal.ops),
        ...top,
    ];
}

/** The operations of a plan, with the sounds that they play on the disk. */
async function readyOps(state: ClipState, plan: Plan): Promise<{ ops: EditOp[]; splits: EditOp[] }> {
    const planned = planOps(state, plan);
    const splits = await seamOps(state.edit, planned);
    const ops = [...planned, ...splits];
    ensureSounds(ops);
    await ensureTakes(ops, state.movie);
    return { ops, splits };
}

/** The list that belongs to the edit after a plan: which item of it each effect made. */
function listAfter(
    { edit, file }: ClipState,
    plan: Plan,
    splits: readonly EditOp[],
    after: EditProject
): ProposalsFile {
    const gone = new Set(plan.remove.map((proposal) => proposal.id));
    const kept = Object.entries(plan.file.made ?? file.made ?? {}).filter(([id]) => !gone.has(id));
    const made = madeAfterSplits(
        { ...Object.fromEntries(kept), ...Object.fromEntries(madeItems(plan.add, edit, after)) },
        splits,
        after
    );
    return { ...plan.file, made, clock: clockAfter({ steps: file.clock ?? [], ...plan, edit }) };
}

/** The clip as `commit` would leave it. Nothing is saved. */
export async function afterPlan(state: ClipState, plan: Plan): Promise<ClipState> {
    const { movie, edit, input } = state;
    const { ops, splits } = await readyOps(state, plan);

    if (ops.length === 0) {
        return withFile(state, plan.file);
    }

    const { project } = await computeEdit({ project: edit, ops, fresh: true });
    return stateOf({ movie, edit: project, file: listAfter(state, plan, splits, project), facts: input.facts });
}

/** Writes a plan into the edit as one change, so that one undo takes it back, and saves the list that belongs to it. */
export async function commit(state: ClipState, plan: Plan): Promise<{ file: ProposalsFile; warnings: string[] }> {
    const { movie, edit } = state;
    mustHoldClip(movie);
    const { ops, splits } = await readyOps(state, plan);

    if (ops.length === 0) {
        const file = isSameList(state.file, plan.file)
            ? saveList(state, plan.file)
            : addStep(state, { edit, list: plan.file, say: plan.say });
        return { file, warnings: [...(plan.warnings ?? [])] };
    }

    const answer = await applyEdit(movie, ops);
    const list = listAfter(state, plan, splits, answer.project);
    const file = addStep(state, { edit: answer.project, list, say: plan.say });
    return { file, warnings: [...(answer.warnings ?? []), ...(plan.warnings ?? [])] };
}

/** Operations that belong to no proposal, such as other ends of the clip, as one step with a name. */
export async function commitOps(
    state: ClipState,
    ops: readonly EditOp[],
    say: string,
    /** What the step says about the proposals, read from the edit after it. */
    after?: (proposals: readonly Proposal[], edit: EditProject) => Proposal[]
): Promise<string[]> {
    mustHoldClip(state.movie);
    const splits = await seamOps(state.edit, ops);
    const answer = await applyEdit(state.movie, [...ops, ...splits]);
    const made = splits.length > 0 ? madeAfterSplits(state.file.made ?? {}, splits, answer.project) : state.file.made;
    const list = {
        ...state.file,
        ...(made ? { made } : {}),
        ...(after ? { proposals: after(state.file.proposals, answer.project) } : {}),
    };
    addStep(state, { edit: answer.project, list: withClock(state, list, answer.project), say });
    return answer.warnings ?? [];
}

const withClock = ({ file, edit: before }: ClipState, list: ProposalsFile, edit: EditProject): ProposalsFile =>
    file.clock ? { ...list, clock: clockAfterTrim(file.clock, before, edit) } : list;

/** The cuts that somebody made in another shape of the clip, as one step of the clip. `next`: the whole edit with them. */
export function commitEdit(state: ClipState, next: EditProject, say: string): EditProject {
    mustHoldClip(state.movie);
    const edit = saveWholeEdit(editPathOf(state.movie), { now: state.edit, next, as: "step" });
    addStep(state, { edit, list: withClock(state, state.file, edit), say });
    return edit;
}

/** What the editor changed by itself gets its name among the steps, so that the menu says it after the clip was closed too. */
export const nameStep = (movie: string, say: string): Promise<void> =>
    onClip(movie, async () => {
        const state = await openClip(movie);

        if (standingStep(movie, state.edit).index < 0) {
            const { edit, file } = state;
            const under = stepsUnder(state);
            const first = undoOf(movie, edit)
                .slice(-1)
                .map(({ before }) => ({ edit: editMark(before), say: "", file }));
            const steps = [...(under.length > 0 ? under : first), { edit: editMark(edit), say, file }].slice(
                -MOST_STEPS
            );
            saveProposals({ ...file, edit: editMark(edit) });
            saveSteps(movie, steps, steps.length - 1);
        }
    });

/** Whether a person would see no difference: the same answers, choices and values. */
function isSameList(a: ProposalsFile, b: ProposalsFile): boolean {
    const text = ({ edit: _edit, ...list }: ProposalsFile) => SafeJSON.stringify(list, { strict: true });
    return text(a) === text(b);
}

function addStep(
    state: ClipState,
    { edit, list, say }: { edit: EditProject; list: ProposalsFile; say: string }
): ProposalsFile {
    const file = saveProposals({ ...list, edit: editMark(edit) });
    const { index } = standingStep(state.movie, state.edit);
    const under = stepsUnder(state);
    // Somebody changed the clip in the editor before this, and nobody gave it a name. The first step of all has none: it
    // only remembers the clip before it.
    const here =
        index >= 0 ? [] : [{ edit: editMark(state.edit), say: under.length > 0 ? HAND : "", file: state.file }];
    const all = [...under, ...here, { edit: editMark(edit), say, file }].slice(-MOST_STEPS);
    saveSteps(state.movie, all, all.length - 1);
    return file;
}

/** What the menu calls a change of the editor that has no name. */
export const HAND = "Change in the editor";

/** The steps that a new one stands on: without the ones that were taken back, and none when no Undo leads back to them. */
function stepsUnder({ movie, edit }: ClipState): Step[] {
    const { index, last, steps } = standingStep(movie, edit);

    if (index >= 0) {
        return steps.slice(0, index + 1);
    }

    const { edit: mark } = steps[last] ?? {};
    const leadsBack = undoOf(movie, edit).some(({ before }) => mark !== undefined && editMarks(before).includes(mark));
    return leadsBack ? steps.slice(0, last + 1) : [];
}

const undoOf = (movie: string, { revision }: EditProject) => {
    const { steps } = readUndoJournal(editPathOf(movie));
    return steps.at(-1)?.afterRevision === revision ? steps : [];
};

/**
 * The names of the menu of a clip. A change that an agent made with the editor's own command is no step here, and an undo
 * takes it back all the same, so it is called after its operations.
 */
export function clipStepNames(movie: string, edit: EditProject): ReturnType<typeof stepNames> {
    const names = stepNames(movie, edit);
    const last = standingStep(movie, edit).index < 0 ? undoOf(movie, edit).at(-1) : undefined;
    return last ? { ...names, undo: stepWords(last.ops?.join(", ") ?? "") || HAND } : names;
}

/** Asks the director again and saves the list. Nothing in the edit changes. */
export const refreshList = (state: ClipState): ProposalsFile =>
    saveList(state, { ...state.file, proposals: propose(state.input) });

function saveList(state: ClipState, list: ProposalsFile): ProposalsFile {
    mustHoldClip(state.movie);
    const marks = editMarks(state.edit);
    const file = saveProposals({ ...list, edit: marks[0] });
    const { index, steps } = standingStep(state.movie, state.edit);

    // The step that the edit stands at keeps the newest list, so an undo and a redo come back to it.
    if (index >= 0) {
        saveSteps(
            state.movie,
            // Steps that share this edit keep sharing it, also when its mark was made by an older version.
            steps.map((step, at) => {
                const edit = marks.includes(step.edit) ? marks[0] : step.edit;
                return at === index ? { ...step, edit, file } : { ...step, edit };
            }),
            index
        );
    }

    return file;
}

/** Takes the last change of the clip back, also one that left the edit as it was. */
export const undoStep = (movie: string): Promise<void> => onClip(movie, () => goSteps(movie, -1, undoLastEdit));
/** Makes the change again that the last undo took back. */
export const redoStep = (movie: string): Promise<void> => onClip(movie, () => goSteps(movie, 1, redoLastEdit));

/** One step, with the ones that the app made because of it. */
async function goSteps(movie: string, by: -1 | 1, inEditor: typeof undoLastEdit): Promise<void> {
    let isAlong = true;

    for (let left = MOST_STEPS; isAlong && left > 0; left--) {
        isAlong = await goStep(movie, by, inEditor);
    }
}

/** Answers whether the next step in this direction belongs to the one that was just made or taken back. */
async function goStep(movie: string, by: -1 | 1, inEditor: typeof undoLastEdit): Promise<boolean> {
    const { project: now } = await openProject(movie);
    const { index, steps } = standingStep(movie, now);
    const next = index >= 0 ? steps[index + by] : undefined;
    const isAlong = index >= 0 && (by < 0 ? steps[index] : steps[index + 2])?.along === true;

    if (next && editMarks(now).includes(next.edit)) {
        const saved = readProposals(movie);
        saveProposals(saved ? keepAnswers(next.file, saved) : next.file);
        saveSteps(movie, steps, index + by);
        return isAlong;
    }

    const { project } = await inEditor(movie);

    if (next && editMarks(project).includes(next.edit)) {
        const saved = readProposals(movie);
        // Without the list of that step a change that follows in the editor is read against the one from before the undo:
        // its texts are not in the edit, so the captions counted as gone (29 December 2026).
        saveProposals(saved ? keepAnswers(next.file, saved) : next.file);
        saveSteps(movie, steps, index + by);
    }

    return isAlong;
}
