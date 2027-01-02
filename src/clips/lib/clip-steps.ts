import { existsSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { mapStrings } from "@genesiscz/utils/object";
import { type EditProject, parseProject, projectFileText } from "@genesiscz/utils/recording-editor/project";
import { z } from "zod";
import { faceRecordSchema } from "./compilation/face-record";
import { readJsonFile, writeJsonFile } from "./json-file";
import { stepsPathFor, withoutHome } from "./paths";
import { listOfToday, proposalsFileSchema } from "./proposals";
import { stepWords } from "./step-words";

/**
 * The steps of a clip beside its edit: what each one was called, and the list of proposals after it. The edit itself has the
 * editor's own undo, and the mark of an edit says which step belongs to it.
 */

/** After how many steps the oldest is forgotten. The editor's own undo goes further and then opens the proposals. */
export const MOST_STEPS = 16;
const stepSchema = z.object({
    /** The edit after the step. */
    edit: z.string(),
    /** What the step did, for the menu: "Zoom on the reaction". */
    say: z.string(),
    file: proposalsFileSchema,
    /** Only beside the edit of another shape: what it had taken over from the clip after this step. */
    shape: faceRecordSchema.optional(),
    /** Only there: the step changed the clip itself. The marks of the clip's own edit before and after it. */
    clip: z.object({ before: z.string(), after: z.string() }).optional(),
    /** Only there: the app made it because of the step before, so one undo takes both back, and the menu names that one. */
    along: z.literal(true).optional(),
});
const stepsSchema = z.object({
    version: z.literal(1),
    steps: z.array(stepSchema),
    /**
     * Where the clip stands when several steps share one edit: a choice such as "no zooms" in a clip without a zoom
     * changes the list and not the edit, and an undo has to take that back and not the change before it.
     */
    at: z.number().int().nonnegative().optional(),
});
export type Step = z.infer<typeof stepSchema>;

/** Every reader of the saved steps goes through here: an older list in them gets the shape of today. */
function readStepsFile(movie: string): { steps: Step[]; at?: number } {
    const saved = readJsonFile(stepsPathFor(movie), stepsSchema);
    const steps = saved?.steps.map((step) => ({ ...step, file: listOfToday(step.file) })) ?? [];
    return { steps, at: saved?.at };
}

export const readSteps = (movie: string): Step[] => readStepsFile(movie).steps;

export function saveSteps(movie: string, steps: readonly Step[], at?: number): void {
    writeJsonFile(stepsPathFor(movie), stepsSchema, { version: 1, steps: [...steps], at });
}

/** The same for two edits with the same content, whichever revision each one has. */
export const editMark = (edit: EditProject): string => editMarks(edit)[0];

/** The mark of an edit, and the one that files of before 2026-12-28 have for it: that one held the home too. */
export function editMarks(edit: EditProject): [string, string] {
    const plain = parseProject(projectFileText({ ...edit, revision: 0, updatedBy: undefined }), "clip state");
    const mark = (text: string) => Bun.hash(text).toString(16);
    return [mark(SafeJSON.stringify(mapStrings(plain, withoutHome))), mark(projectFileText(plain))];
}

/**
 * The step that the edit stands at, when nobody else has changed it since. `last`: the one that it stood at before somebody
 * did, or -1.
 */
export function standingStep(movie: string, edit: EditProject): { index: number; last: number; steps: Step[] } {
    const { steps, at = -1 } = readStepsFile(movie);
    const marks = editMarks(edit);
    const isHere = (step: Step | undefined) => step !== undefined && marks.includes(step.edit);
    const index = isHere(steps[at]) ? at : steps.findLastIndex(isHere);
    return { index, last: index >= 0 ? index : steps[at] ? at : steps.length - 1, steps };
}

/** The steps after the one that left the edit like `since` belong to it. */
export function stepsGoAlong(movie: string, since: string): void {
    const { steps, at } = readStepsFile(movie);
    const first = steps.findLastIndex((step) => step.edit === since);

    if (first >= 0) {
        saveSteps(
            movie,
            steps.map((step, index) => (index > first ? { ...step, along: true } : step)),
            at
        );
    }
}

/** What an undo would take back and a redo would do again, in words, or null. */
export function stepNames(movie: string, edit: EditProject): { undo: string | null; redo: string | null } {
    if (!existsSync(stepsPathFor(movie))) {
        return { undo: null, redo: null };
    }

    const { index, steps } = standingStep(movie, edit);
    const led = steps.slice(0, index + 1).findLast((step) => !step.along);
    const next = index >= 0 ? steps[index + 1] : undefined;
    return { undo: stepWords(led?.say ?? "") || null, redo: stepWords(next?.say ?? "") || null };
}
