import { editPathOf, readUndoJournal } from "@app/recorder/lib/edit";
import { type EditProject, readProject } from "@genesiscz/utils/recording-editor/project";
import { clipFormat } from "./clip-format";
import { onClip } from "./clip-line";
import { commit, commitEdit, openClip } from "./clip-state";
import { editMark, stepsGoAlong } from "./clip-steps";
import { wholePicture } from "./compilation/faces";
import { layoutEffectOf } from "./effects/layout-of";
import { planScenes } from "./tune";

/** The soft copies that fill the bands of a shape without a layout of its own. */
const BACKDROP = "Backdrop";

/** The edit without the layout that was drawn for another shape, or with the whole picture where this shape has none. */
function redrawn(edit: EditProject, { ownLayout }: { ownLayout: boolean }): EditProject {
    const format = clipFormat(edit);
    const media = edit.layers?.media ?? [];
    const whole = ownLayout ? null : wholePicture(edit, format);
    const kept = media.filter((layer) => (ownLayout ? layer.name !== BACKDROP : layer.source !== "movie"));
    return {
        ...edit,
        frame: edit.frame && { ...edit.frame, fit: ownLayout ? "cover" : "contain" },
        layers: { order: [], ...edit.layers, media: [...(whole?.layers?.media ?? []), ...kept] },
    };
}

/**
 * The layout of a clip is drawn for one shape of the picture. When the step before this one gave the clip another shape
 * (the frame tool), the picture is laid out again for it: with the layout of that shape, or whole where it has none.
 * Without this the layers of the old shape cut it through.
 */
export async function layOutForShape(movie: string): Promise<void> {
    const path = editPathOf(movie);
    const now = readProject(path);
    const last = readUndoJournal(path).steps.findLast((step) => step.afterRevision === now.revision);

    if (!last || clipFormat(last.before).id === clipFormat(now).id) {
        return;
    }

    const { id } = clipFormat(now);
    const ownLayout = id === "9x16" || layoutEffectOf(id) !== undefined;
    const say = `Laid out for ${id}`;
    await onClip(movie, async () => {
        const state = await openClip(movie);
        const next = redrawn(state.edit, { ownLayout });

        // A commit that changes nothing is a step of the editor, and one Undo would stop at it.
        if (editMark(next) !== editMark(state.edit)) {
            commitEdit(state, next, say);
        }
    });

    if (ownLayout) {
        await onClip(movie, async () => {
            const state = await openClip(movie);
            const scenes = state.file.scenes ?? { choices: [], changes: [] };
            await commit(state, planScenes(state, scenes, { say, replace: true }));
        });
    }

    // Another shape is one wish, so one undo takes the shape and its layout back.
    await onClip(movie, async () => stepsGoAlong(movie, editMark(now)));
}
