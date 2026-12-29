import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { editPathOf, openProject } from "@app/recorder/lib/edit";
import { applyEdit, redoLastEdit, undoLastEdit } from "@app/recorder/lib/movie-client";
import type { FrameFormat } from "@genesiscz/utils/recording-editor/formats";
import { type EditProject, readProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import { type Clip, readClip } from "../clip";
import { clipFormat } from "../clip-format";
import { onClip } from "../clip-line";
import { proposeForMovie } from "../clip-proposals";
import {
    commitEdit,
    HAND,
    keepAnswers,
    nameStep,
    openClip,
    reconciled,
    redoStep,
    stateOf,
    undoStep,
} from "../clip-state";
import { editMark, editMarks, MOST_STEPS, type Step, saveSteps, standingStep } from "../clip-steps";
import { propose } from "../director";
import { portraitFrame } from "../effects/portrait";
import { readFacts } from "../facts";
import { faceEditPath } from "../paths";
import { type ProposalsFile, readProposals, saveProposals } from "../proposals";
import { canGoBack, canGoForth, saveWholeEdit } from "../whole-edit";
import { savedFace, saveFaceRecord } from "./face-files";
import type { Chosen } from "./face-list";
import { faceNow, homeOf } from "./face-now";
import type { FaceRecord } from "./face-record";
import { renewWords } from "./face-words";
import { CANVAS, canvasMark, cutsMark, cutsOf } from "./faces";
import type { FaceKind } from "./parts";

/**
 * A clip in another shape while a person works on it. Its edit has one Undo, whoever made the change: a tool of a clip, a
 * tool of the recording editor, or a change of the clip itself that was made from here. The cuts and the words are the clip's
 * in every shape, so such a step lies in both, and going back takes both.
 */

export { HAND } from "../clip-state";

const isOwnShape = async (clip: Clip, format: FrameFormat): Promise<boolean> =>
    clipFormat((await homeOf(clip)).edit).id === format.id;

/** Holds the clip and its shape, so that nothing of the two changes in between. */
const onShape = <T>(clip: Clip, format: FrameFormat, work: (path: string) => Promise<T>): Promise<T> =>
    onClip(clip.movie, () => {
        const path = faceEditPath(clip.id, format.id);
        return onClip(path, () => work(path));
    });

async function homeMark({ movie }: Pick<Clip, "movie">): Promise<string> {
    return editMark((await openProject(movie)).project);
}

/** Cuts and joins that somebody made here belong to the clip. Answers the marks of the clip before and after, or null. */
async function cutsToClip(
    clip: Clip,
    edit: EditProject,
    record: FaceRecord,
    say: string
): Promise<Step["clip"] | null> {
    if (cutsMark(edit) === record.wrote[CUTS]) {
        return null;
    }

    const { movie } = clip;

    if (!existsSync(editPathOf(movie))) {
        await applyEdit(movie, [portraitFrame()]);
    }

    const now = (await openProject(movie)).project;
    const next = { ...now, transitions: undefined, ...cutsOf(edit) };
    const after = readFacts(movie)
        ? commitEdit(await openClip(movie), next, say)
        : saveWholeEdit(editPathOf(movie), { now, next, as: "step" });
    return { before: editMark(now), after: editMark(after) };
}

const CUTS = "cuts";

/**
 * Works the shape out from the clip and from what somebody did here, and writes it. The step that it stands at goes with it.
 * "step": the change so far is only in the list, and what it does to the edit has to go into Undo.
 */
async function follow(clip: Clip, format: FrameFormat, as: "same" | "step"): Promise<{ path: string; kind: FaceKind }> {
    const path = faceEditPath(clip.id, format.id);
    const before = readProject(path);
    const saved = await savedFace(clip.id, format.id);
    const { index, steps } = standingStep(path, before);
    const cuts = saved ? await cutsToClip(clip, before, saved.record, steps[index]?.say || HAND) : null;

    if (saved && cuts) {
        const wrote = { ...saved.record.wrote, [CUTS]: cutsMark(before) };
        saveFaceRecord(clip.id, format.id, { ...saved.record, wrote });
    }

    const { kind, edit, list } = await faceNow(clip, format);

    if (!list) {
        return { path: editPathOf(clip.movie), kind };
    }

    const plain = (one: EditProject) => ({ ...one, updatedBy: undefined, revision: 0 });
    const now = Bun.deepEquals(plain(before), plain(edit))
        ? before
        : saveWholeEdit(path, { now: before, next: edit, as });
    const mark = editMark(now);
    const file = saveProposals({ ...(await withIdeas(clip, { path, edit: now, file: list.file })), edit: mark });
    const old = editMarks(before);
    saveSteps(
        path,
        steps.map((step, at) => {
            if (at === index) {
                return { ...step, edit: mark, file, shape: list.record, ...(cuts ? { clip: cuts } : {}) };
            }

            // Steps that share this edit keep sharing it.
            return as === "same" && old.includes(step.edit) ? { ...step, edit: mark } : step;
        }),
        Math.max(0, index)
    );
    saveFaceRecord(clip.id, format.id, list.record);
    return { path, kind };
}

/** What the director would add in this shape. The effects that stand here stay as they are. */
async function withIdeas(
    { movie }: Clip,
    { path, edit, file }: { path: string; edit: EditProject; file: ProposalsFile }
): Promise<ProposalsFile> {
    return readFacts(movie)
        ? { ...file, proposals: propose((await stateOf({ movie: path, edit, file })).input) }
        : file;
}

/** One more step that stands at the edit as it is on the disk. */
function pushStep(path: string, step: Omit<Step, "edit">): void {
    const mark = editMark(readProject(path));
    const { last, steps } = standingStep(path, readProject(path));
    const all = [...steps.slice(0, last + 1), { ...step, edit: mark }].slice(-MOST_STEPS);
    saveSteps(path, all, all.length - 1);
}

/**
 * Brings the shape up to this moment: what the clip has now, and what somebody did with a tool of the recording editor, which
 * becomes a step with a name. `say`: what the menu calls that one.
 */
export function settleFace(
    clip: Clip,
    format: FrameFormat,
    say: string = HAND
): Promise<{ path: string; kind: FaceKind }> {
    return onShape(clip, format, async (path) => {
        if (await isOwnShape(clip, format)) {
            await (existsSync(editPathOf(clip.movie)) && readFacts(clip.movie) ? nameStep(clip.movie, say) : undefined);
            return { path: editPathOf(clip.movie), kind: "own" };
        }

        if (!existsSync(path)) {
            return firstFace(clip, format, path);
        }

        const edit = readProject(path);
        const { index } = standingStep(path, edit);

        if (index < 0) {
            const saved = await savedFace(clip.id, format.id);
            const shape = saved?.record;
            pushStep(path, { say, file: reconciled(path, edit), ...(shape ? { shape } : {}) });
        }

        return follow(clip, format, "same");
    });
}

/** The edit of a shape that nobody worked on yet. */
async function firstFace(clip: Clip, format: FrameFormat, path: string): Promise<{ path: string; kind: FaceKind }> {
    const { kind, edit, list } = await faceNow(clip, format);

    if (!list) {
        return { path: editPathOf(clip.movie), kind };
    }

    mkdirSync(dirname(path), { recursive: true });
    const mark = editMark(writeProject(path, edit, "plan"));
    const file = saveProposals({ ...(await withIdeas(clip, { path, edit, file: list.file })), edit: mark });
    saveSteps(path, [{ edit: mark, say: "", file, shape: list.record }], 0);
    saveFaceRecord(clip.id, format.id, list.record);
    return { path, kind };
}

/** Whether somebody holds an effect of the canvas in his own hands. Then the list alone cannot make the canvas again. */
const isByHand = (file: ProposalsFile | undefined): boolean =>
    file?.proposals.some((item) => item.state === "accepted" && Boolean(item.apart || item.changedInEditor)) ?? false;

/**
 * A change of the clip in this shape. `work` gets the path that names the shape. "list": another layout, another value of an
 * effect. The canvas follows from the list, so the director goes on laying it out. "hand": an element of the edit itself.
 */
export function inFace<T>(
    clip: Clip,
    format: FrameFormat,
    work: (path: string) => Promise<T>,
    by: "list" | "hand" = "list"
): Promise<T> {
    return onShape(clip, format, async (path) => {
        const { kind } = await settleFace(clip, format);

        if (kind === "own") {
            return work(clip.movie);
        }

        const before = await savedFace(clip.id, format.id);
        const isDirected = before !== null && canvasMark(before) === before.wrote[CANVAS.id];
        const answer = await work(path);
        const after = await savedFace(clip.id, format.id);

        if (!before || !after) {
            return answer;
        }

        if (standingStep(path, after.edit).index < 0) {
            pushStep(path, { say: HAND, file: reconciled(path, after.edit), shape: after.record });
        }

        if (by === "list" && isDirected && !isByHand(readProposals(path))) {
            const wrote = { ...after.record.wrote, [CANVAS.id]: canvasMark(after) };
            saveFaceRecord(clip.id, format.id, { ...after.record, wrote });
        }

        await follow(clip, format, after.edit.revision === before.edit.revision ? "step" : "same");
        return answer;
    });
}

/** A choice about this shape that only its list and its record hold. */
export const chooseInFace = (
    clip: Clip,
    format: FrameFormat,
    say: string,
    choose: (now: Chosen) => Chosen
): Promise<void> =>
    onShape(clip, format, async (path) => {
        await settleFace(clip, format);
        const saved = await savedFace(clip.id, format.id);

        if (!saved) {
            return;
        }

        const { edit } = saved;
        const { file, record, texts = [] } = choose({ file: reconciled(path, edit), record: saved.record });
        // The director makes his canvas again from the list. One that somebody changed loses only what was named.
        const isLeft = canvasMark(saved) !== saved.wrote[CANVAS.id] && edit.texts?.some(({ id }) => texts.includes(id));
        const next = { ...edit, texts: edit.texts?.filter(({ id }) => !texts.includes(id)) };
        const now = isLeft ? saveWholeEdit(path, { now: edit, next, as: "step" }) : edit;
        pushStep(path, { say, file: saveProposals({ ...file, edit: editMark(now) }), shape: record });
        saveFaceRecord(clip.id, format.id, record);
        await follow(clip, format, isLeft ? "same" : "step");
    });

/**
 * A change of the clip itself that a person makes from this shape: a corrected word, a cut. It holds in every shape, and it is
 * one step of this one too.
 */
export function throughFace<T>(clip: Clip, format: FrameFormat, work: (movie: string) => Promise<T>): Promise<T> {
    return onShape(clip, format, async (path) => {
        const { kind } = await settleFace(clip, format);
        const was = await homeMark(clip);
        const answer = await work(clip.movie);

        if (kind === "own") {
            return answer;
        }

        // A longer clip has another record now.
        const now = readClip(clip.id);
        const { project } = await openProject(now.movie);
        const after = editMark(project);

        if (after === was) {
            await follow(now, format, "same");
            return answer;
        }

        const { index, steps } = standingStep(now.movie, project);
        const step = {
            say: steps[index]?.say || HAND,
            clip: { before: steps[index - 1]?.edit ?? was, after },
        };
        const before = await savedFace(now.id, format.id);

        if (before && canvasMark(before) !== before.wrote[CANVAS.id] && readFacts(now.movie)) {
            await renewWords(path);
        }

        const edit = readProject(path);
        const isRenewed = before !== null && edit.revision !== before.edit.revision;

        if (isRenewed) {
            // Both are one correction for whoever made it, so they are one step.
            const here = standingStep(path, edit);
            saveSteps(
                path,
                here.steps.map((one, at) => (at === here.index ? { ...one, ...step } : one)),
                here.index
            );
        } else {
            pushStep(path, {
                ...{ ...step, file: reconciled(path, edit) },
                ...(before ? { shape: before.record } : {}),
            });
        }

        await follow(now, format, isRenewed ? "same" : "step");
        return answer;
    });
}

const LATER = "The clip was changed in its own shape after this, so its cuts and words stay as they are now.";

/** Takes the last change back, or makes it again, whoever made it. Answers what a person has to know about it. */
export function stepFace(clip: Clip, format: FrameFormat, by: -1 | 1): Promise<string[]> {
    return onShape(clip, format, async (path) => {
        const { kind } = await settleFace(clip, format);

        if (kind === "own") {
            await (by < 0 ? undoStep(clip.movie) : redoStep(clip.movie));
            return [];
        }

        const edit = readProject(path);
        const { index, steps } = standingStep(path, edit);
        const next = steps[index + by];
        const isList = next !== undefined && editMarks(edit).includes(next.edit);

        if (!isList && !(by < 0 ? canGoBack(path, edit) : canGoForth(path, edit))) {
            throw new Error(`There is nothing to ${by < 0 ? "take back" : "do again"} in this shape.`);
        }

        // The step that goes, or the one that comes again.
        const step = by < 0 ? steps[index] : next;
        const warnings = step?.clip ? await stepClip(clip, step.clip, by) : [];
        const { project } = isList ? { project: edit } : await (by < 0 ? undoLastEdit(path) : redoLastEdit(path));
        const isKnown = next !== undefined && editMarks(project).includes(next.edit);
        const saved = readProposals(path);

        if (isKnown) {
            saveProposals(saved ? keepAnswers(next.file, saved) : next.file);
            saveSteps(path, steps, index + by);
        } else {
            // Several changes of the editor became one step, and Undo stands between them now.
            const at = by < 0 ? index : index + 1;
            const here = { edit: editMark(project), say: HAND, file: reconciled(path, project), shape: next?.shape };
            saveSteps(path, [...steps.slice(0, at), here, ...steps.slice(at)], at);
        }

        if (next?.shape) {
            saveFaceRecord(clip.id, format.id, next.shape);
        }

        await follow(clip, format, "same");
        return warnings;
    });
}

/** The part of a step that lies in the clip itself. It only goes while nothing newer stands on it there. */
async function stepClip(clip: Clip, { before, after }: NonNullable<Step["clip"]>, by: -1 | 1): Promise<string[]> {
    if (!editMarks((await openProject(clip.movie)).project).includes(by < 0 ? after : before)) {
        return [LATER];
    }

    await (by < 0 ? undoStep(clip.movie) : redoStep(clip.movie));

    if (readFacts(clip.movie)) {
        await proposeForMovie(clip.movie);
    }

    return [];
}
