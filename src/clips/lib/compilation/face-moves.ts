import { existsSync } from "node:fs";
import { writeUndoJournal } from "@app/recorder/lib/edit";
import { FRAME_FORMATS } from "@genesiscz/utils/recording-editor/formats";
import { type EditProject, readProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import type { Clip } from "../clip";
import { editMark, saveSteps } from "../clip-steps";
import { faceEditPath } from "../paths";
import { type ProposalsFile, readProposals, saveProposals } from "../proposals";
import { type Shift, shiftedId, shiftList, withNames } from "../shift-times";
import { readFaceFile, saveFaceRecord } from "./face-files";
import { choiceOf } from "./face-list";
import { sectionMarks } from "./faces";

/**
 * The other shapes of a clip whose movie begins earlier now: every second in them moves with it. Answers what writes them, so
 * that the movie, the clip and its shapes change together. Their Undo begins anew here, as the new seconds are no step of it.
 */
export function movedFaces(
    clip: Clip,
    { shift, longer }: { shift: Shift; longer: (edit: EditProject) => EditProject }
): Array<() => void> {
    const home = readProposals(clip.movie)?.proposals ?? [];
    return FRAME_FORMATS.flatMap(({ id: format }) => {
        const path = faceEditPath(clip.id, format);
        const record = readFaceFile(clip.id, format);

        if (!record || !existsSync(path)) {
            return [];
        }

        const edit = readProject(path);
        const next = longer(edit);
        const list: ProposalsFile = readProposals(path) ?? { version: 1, movie: path, proposals: [] };
        const names = new Map([...home, ...list.proposals].map((item) => [item.id, shiftedId(item, shift)] as const));
        const file = withNames(shiftList(list, shift), names);
        const [was, is] = [sectionMarks(edit, record.captions), sectionMarks(next, record.captions)];
        // What followed the clip goes on following it, and what somebody changed here stays his.
        const wrote = Object.fromEntries(
            Object.entries(record.wrote).map(([section, mark]) => [section, was[section] === mark ? is[section] : mark])
        );
        const follows = Object.fromEntries(
            Object.entries(record.follows).map(([id, choice]) => {
                const index = list.proposals.findIndex((item) => item.id === id);
                const isAsBefore = index >= 0 && choiceOf(list.proposals[index]) === choice;
                return [names.get(id) ?? id, isAsBefore ? choiceOf(file.proposals[index]) : choice];
            })
        );
        const out = record.out.map((id) => names.get(id) ?? id);
        return [
            () => {
                const mark = editMark(writeProject(path, next, "clips"));
                const shape = { wrote, captions: record.captions, follows, out };
                writeUndoJournal(path, { steps: [], redo: [] });
                saveSteps(path, [{ edit: mark, say: "", file: saveProposals({ ...file, edit: mark }), shape }], 0);
                saveFaceRecord(clip.id, format, shape);
            },
        ];
    });
}
