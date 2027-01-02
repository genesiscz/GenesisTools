import { editPathOf, readUndoJournal } from "@app/recorder/lib/edit";
import { SafeJSON } from "@genesiscz/utils/json";
import { readProject } from "@genesiscz/utils/recording-editor/project";
import { CAPTIONS } from "./caption-choice";
import { onClip } from "./clip-line";
import { commit, openClip } from "./clip-state";
import { editMark, stepsGoAlong } from "./clip-steps";
import type { ProposalsFile } from "./proposals";
import { planTune } from "./tune";

const written = ({ proposals }: ProposalsFile, id: string) =>
    SafeJSON.stringify(proposals.find((item) => item.id === id)?.ops ?? [], { strict: true });

/** Whether the last step of the edit changed what plays. */
export function lastStepCuts(movie: string): boolean {
    const path = editPathOf(movie);
    const now = readProject(path);
    const last = readUndoJournal(path).steps.findLast((step) => step.afterRevision === now.revision);
    const plays = (clips: typeof now.clips) => SafeJSON.stringify(clips, { strict: true });
    return last !== undefined && plays(last.before.clips) !== plays(now.clips);
}

/**
 * The captions are written around the cuts of a clip, so they are written again after one: a card of four words whose
 * first word was cut out showed it all the same, in the file too (29 December 2026). It is the same wish as the cut, so one
 * undo takes both back. Lines that a person wrote over, or took apart, stay as he left them.
 */
export const captionsAfterCut = (movie: string): Promise<void> =>
    onClip(movie, async () => {
        const state = await openClip(movie);
        const captions = state.file.proposals.find(
            (item) => item.effect === CAPTIONS && item.state === "accepted" && !item.apart && !item.changedInEditor
        );

        if (!captions) {
            return;
        }

        const plan = planTune(state, captions.id, {});

        if (written(plan.file, captions.id) !== written(state.file, captions.id)) {
            await commit(state, plan);
            stepsGoAlong(movie, editMark(state.edit));
        }
    });
