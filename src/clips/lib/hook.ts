import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import { getStyle } from "@genesiscz/utils/recording-editor/style-library/store";
import type { Proposal } from "./proposals";

/** The words over the first seconds of a clip, whoever wrote them. */

export interface Hook {
    text: string;
    /** In seconds of the movie. */
    fromSec: number;
    toSec: number;
}

/** A hook stands there when the clip starts. A text that comes later says something else. */
const HOOK_WITHIN_US = 1_500_000;
export const HOOK_EFFECT = "hook-text";

/** A plate that says who somebody is. It can stand over the first seconds beside the hook. */
export function isNoteLook(edit: EditProject, look: string | undefined): boolean {
    const style = look && getStyle(edit.looks?.[look]?.from?.style ?? look);
    return !!style && style.kind === "text" && style.uses.includes("note");
}

/** The text of the edit that is the hook. Captions, notes and the texts of other effects are none. */
export function hookNote(edit: EditProject, proposals: readonly Proposal[]) {
    const start = edit.clips[0]?.fromUs;

    if (start === undefined) {
        return null;
    }

    const ofEffects = new Set(
        proposals
            .filter(({ effect, state }) => state === "accepted" && effect !== HOOK_EFFECT)
            .flatMap(({ ops }) => ops)
            .flatMap((op) => (op.op === "text" ? [op.text] : []))
    );
    const [note] = (edit.texts ?? [])
        .filter(({ text, words, look }) => !words && !ofEffects.has(text) && !isNoteLook(edit, look))
        .filter(({ startUs, endUs }) => endUs > start && startUs - start <= HOOK_WITHIN_US)
        .sort((a, b) => b.endUs - b.startUs - (a.endUs - a.startUs));
    return note ?? null;
}

export function hookIn(edit: EditProject, proposals: readonly Proposal[]): Hook | null {
    const note = hookNote(edit, proposals);
    return note && { text: note.text, fromSec: note.startUs / 1e6, toSec: note.endUs / 1e6 };
}
