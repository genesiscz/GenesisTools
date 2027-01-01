import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import { getStyle, lookForEdit } from "@genesiscz/utils/recording-editor/style-library/store";
import type { TopLooks } from "./top-write";
import { NO_NOTE, noteOf, type Plan, transitionOf } from "./types";

export const hasNoteStyle = (id: string): boolean => id === NO_NOTE || getStyle(id)?.kind === "text";
export const hasTransition = (id: string): boolean => getStyle(id)?.kind === "transition";

/** The looks that a plan names, from the library. One that is gone from there is taken from the edit that has a copy. */
export function topLooks(plan: Plan, kept: EditProject | null): TopLooks {
    const notes = new Set([plan.defaults.note.style, ...plan.entries.map((entry) => noteOf(plan, entry).style)]);
    const joins = new Set(plan.entries.map((entry) => transitionOf(plan, entry).look));
    notes.delete(NO_NOTE);
    return {
        notes: Object.fromEntries(
            [...notes].map((id) => {
                const style = getStyle(id);
                const look = style?.kind === "text" ? lookForEdit(style) : kept?.looks?.[id];

                if (!look) {
                    throw new Error(`There is no style "${id}" for a note in the library any more. Choose another one`);
                }

                return [id, look];
            })
        ),
        transitions: Object.fromEntries(
            [...joins].flatMap((id) => {
                const style = getStyle(id);
                const look =
                    style?.kind === "transition"
                        ? { ...style.transition, from: { style: style.id, revision: style.revision } }
                        : kept?.transitions?.looks?.[id];
                return look ? [[id, look]] : [];
            })
        ),
    };
}
