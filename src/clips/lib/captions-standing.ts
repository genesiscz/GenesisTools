import { timeToUs } from "@genesiscz/utils/recording-editor/plan";
import type { EditOp, EditProject } from "@genesiscz/utils/recording-editor/project";

/** A word of a caption written twice begins at the same moment; this is only the rounding between the two. */
const SAME_US = 30_000;

/**
 * The captions of the edit that new captions would write a second time. The clip's list can have lost who wrote them,
 * and then the new ones stand beside the old ones: every line is on the screen twice. A caption is known by its word
 * times, which are the moments at which the voice says them; a title or a note of a person has none of those.
 */
export function captionsReplaced(edit: Pick<EditProject, "texts">, ops: readonly EditOp[]): EditOp[] {
    const starts = ops
        .flatMap((op) => (op.op === "text" ? (op.words ?? []) : []))
        .map((word) => timeToUs(word.from))
        .sort((a, b) => a - b);

    if (starts.length === 0) {
        return [];
    }

    const isSaidAgain = (us: number) => starts.some((start) => Math.abs(start - us) <= SAME_US);
    return (edit.texts ?? [])
        .filter((note) => (note.words?.length ?? 0) > 0 && note.words?.every((word) => isSaidAgain(word.fromUs)))
        .map((note): EditOp => ({ op: "untext", id: note.id }));
}
