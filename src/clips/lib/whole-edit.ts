import { existsSync } from "node:fs";
import { readUndoJournal, writeUndoJournal } from "@app/recorder/lib/edit";
import { withPathArbitrationSync } from "@genesiscz/utils/process/path-arbitration";
import { type EditProject, readProject, writeProject } from "@genesiscz/utils/recording-editor/project";

/**
 * Writes an edit that was worked out as a whole, and keeps its Undo. "step": one more step, which ⌘Z takes back. "same": the
 * last step in another form, because something that it follows is another one now; nobody did anything, so there is nothing to
 * take back.
 */
export function saveWholeEdit(
    path: string,
    { now, next, as }: { now: EditProject; next: EditProject; as: "step" | "same" }
): EditProject {
    return withPathArbitrationSync(path, () => {
        if (existsSync(path) && readProject(path).revision !== now.revision) {
            throw new Error("Somebody changed this clip at the same moment. Try it again.");
        }

        const { steps, redo } = readUndoJournal(path);
        // Steps that end at another revision belong to a history that somebody else broke off.
        const back = steps.at(-1)?.afterRevision === now.revision ? steps : [];
        const forth = redo.at(-1)?.undoneRevision === now.revision ? redo : [];
        const saved = writeProject(path, { ...next, revision: now.revision }, "clips");
        const { revision } = saved;
        writeUndoJournal(
            path,
            as === "step"
                ? { steps: [...back, { before: now, afterRevision: revision, ops: [] }], redo: [] }
                : {
                      steps: back.map((step, at) =>
                          at === back.length - 1 ? { ...step, afterRevision: revision } : step
                      ),
                      redo: forth.map((step) => ({ ...step, undoneRevision: revision })),
                  }
        );
        return saved;
    });
}

/** Whether the editor's own Undo has a step for the edit as it is now. */
export const canGoBack = (path: string, { revision }: Pick<EditProject, "revision">): boolean =>
    readUndoJournal(path).steps.at(-1)?.afterRevision === revision;
export const canGoForth = (path: string, { revision }: Pick<EditProject, "revision">): boolean =>
    readUndoJournal(path).redo.at(-1)?.undoneRevision === revision;
