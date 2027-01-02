import type { EditOp, EditProject } from "@genesiscz/utils/recording-editor/project";

/** How each kind of thing in an edit is taken out. */
const KINDS: ReadonlyArray<{ ids: (edit: EditProject) => string[]; out: (id: string) => EditOp }> = [
    { ids: (edit) => (edit.texts ?? []).map(({ id }) => id), out: (id) => ({ op: "untext", id }) },
    { ids: (edit) => edit.zooms.map(({ id }) => id), out: (id) => ({ op: "unzoom", id }) },
    { ids: (edit) => (edit.shapes ?? []).map(({ id }) => id), out: (id) => ({ op: "unshape", id }) },
    { ids: (edit) => (edit.redactions ?? []).map(({ id }) => id), out: (id) => ({ op: "unredact", id }) },
    { ids: (edit) => (edit.layers?.media ?? []).map(({ id }) => id), out: (id) => ({ op: "layerRemove", id }) },
    { ids: (edit) => (edit.audio.voiceovers ?? []).map(({ id }) => id), out: (id) => ({ op: "unvoiceover", id }) },
];

/** The operations that take these things out by their ids; null when the names are effects. */
export function removalOf(edit: EditProject, names: readonly string[]): EditOp[] | null {
    const ops = names.map((name) => KINDS.find(({ ids }) => ids(edit).includes(name))?.out(name) ?? null);

    if (ops.every((op) => op === null)) {
        return null;
    }

    return ops.map((op, index) => {
        if (!op) {
            throw new Error(
                `${names[index]} is an effect and the others are single things: take them out in two calls`
            );
        }

        return op;
    });
}
