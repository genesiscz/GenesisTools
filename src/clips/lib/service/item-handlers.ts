import { openProject } from "@app/recorder/lib/edit";
import { applyEdit } from "@app/recorder/lib/movie-client";
import type { EditOp, EditProject } from "@genesiscz/utils/recording-editor/project";
import type { Clip } from "../clip";
import { clipFormat } from "../clip-context";
import { onClip } from "../clip-line";
import { type ClipState, commitOps, openClip } from "../clip-state";
import { plannedIn } from "../compilation/planned";
import { takeState } from "../edit-takes";
import { readFacts } from "../facts";
import { type AddedKind, addOps, lookValues, valuesOf } from "../item-make";
import { type EditItem, isLine, itemsOf, type LayerTo, orderOps, removeItemOps, setOps, type Values } from "../items";
import type { Proposal, ProposalsFile } from "../proposals";
import { readProposals } from "../proposals";
import { planApart } from "../tune";
import { type DoorParts, type Shape, shapeDoors } from "./shape-doors";
import { answered } from "./tune-handlers";

interface Opened {
    state: ClipState | null;
    edit: EditProject;
    items: EditItem[];
}

/** One change of the edit: the elements that a hand touches, the operations, and the name of the step. */
interface HandChange {
    touched: readonly EditItem[];
    ops: EditOp[];
    say: string;
    removed?: boolean;
}
function seen(clip: Clip, state: ClipState): Opened {
    const { edit, file, input } = state;
    return {
        state,
        edit,
        items: itemsOf(edit, { file, planned: plannedIn(clip, edit), canvas: input.context.canvas }),
    };
}

/** The edit and the list of a clip, also of one that was never scanned. `movie`: its own, or the path of a shape. */
export async function opened(clip: Clip, movie: string = clip.movie): Promise<Opened> {
    if (readFacts(clip.movie)) {
        return seen(clip, await openClip(movie));
    }

    const { project } = await openProject(movie);
    const planned = plannedIn(clip, project);
    const canvas = clipFormat(project).full;
    return { state: null, edit: project, items: itemsOf(project, { file: readProposals(movie), planned, canvas }) };
}

/**
 * What a person did to an element is his: the effect that made it says so, and keeps off it. Where he took out all of
 * them, that is his answer for this clip.
 */
function handOf(items: readonly EditItem[], made: ProposalsFile["made"], removed: boolean) {
    const owners = new Set(items.flatMap(({ by }) => (by.who === "effect" ? [by.proposal] : [])));
    return (proposals: readonly Proposal[], edit: ClipState["edit"]): Proposal[] =>
        proposals.map((proposal): Proposal => {
            if (!owners.has(proposal.id)) {
                return proposal;
            }

            const state = takeState({ proposal, items: made?.[proposal.id] ?? [] }, edit);
            return removed && state === "gone"
                ? { ...proposal, state: "dropped", changedInEditor: undefined }
                : { ...proposal, changedInEditor: true };
        });
}

export function named({ items }: Pick<Opened, "items">, id: string): EditItem {
    const item = items.find((other) => other.id === id);

    if (!item) {
        throw new Error(`No element ${id} in this clip; item.list names them`);
    }

    return item;
}
export function itemHandlers(parts: DoorParts) {
    const { clipOf } = parts;
    const doors = shapeDoors(parts);
    const now = async (shape: Shape): Promise<Opened> => {
        const clip = clipOf(shape.clipId);
        return shape.format && readFacts(clip.movie) ? seen(clip, await doors.state(shape)) : opened(clip);
    };
    const changeBy = ({ clipId, format }: Shape, plan: (now: Opened) => HandChange, ofClip = false) =>
        answered(async () => {
            const shape = { clipId, format };
            const clip = clipOf(clipId);
            let before = new Set<string>();
            const work = (movie: string) =>
                onClip(movie, async () => {
                    const there = await opened(clip, movie);
                    const { touched, ops, say, removed = false } = plan(there);
                    before = new Set(there.items.map(({ id }) => id));

                    if (!there.state) {
                        return (await applyEdit(movie, ops)).warnings ?? [];
                    }

                    return commitOps(there.state, ops, say, handOf(touched, there.state.file.made, removed));
                });
            const warnings = await (ofClip ? doors.inClip(shape, work) : doors.here(shape, work, "hand"));
            const all = await doors.answer(shape, warnings);
            const { items } = await now(shape);
            return { ...all, items, made: items.find(({ id }) => !before.has(id))?.id ?? null };
        });
    const changeItem = (
        { id, ...shape }: Shape & { id: string },
        plan: (item: EditItem, now: Opened) => Omit<HandChange, "touched">
    ) =>
        changeBy(
            shape,
            (there) => {
                const item = named(there, id);
                return { touched: [item], ...plan(item, there) };
            },
            // What is said is the clip's in every shape.
            isLine({ id })
        );

    return {
        "item.list": (shape: Shape) => answered(async () => ({ items: (await now(shape)).items })),
        "item.set": ({ values, ...at }: Shape & { id: string; values: Values }) =>
            changeItem(at, (item, { edit }) => ({ ops: setOps(item, values, edit), say: `Change of ${item.title}` })),
        "item.remove": (at: Shape & { id: string }) =>
            changeItem(at, (item) => ({ ops: removeItemOps(item), say: `Without ${item.title}`, removed: true })),
        "item.order": ({ to, ...at }: Shape & { id: string; to: LayerTo }) =>
            changeItem(at, (item) => ({ ops: orderOps(item, to), say: `Order of ${item.title}` })),
        "item.get": ({ id, ...shape }: Shape & { id: string }) =>
            answered(async () => {
                const there = await now(shape);
                const item = named(there, id);
                const values = valuesOf(there.edit, item);
                const look = typeof values.look === "string" ? (there.edit.looks?.[values.look] ?? null) : null;
                return { item, values, look };
            }),
        "item.add": ({
            clipId,
            format,
            ...asked
        }: Shape & {
            kind: AddedKind;
            atSec: number;
            toSec?: number;
            values: Values;
        }) => changeBy({ clipId, format }, ({ edit }) => ({ touched: [], ...addOps(edit, asked) })),
        "item.duplicate": ({ id, ...shape }: Shape & { id: string }) =>
            changeBy(shape, (there) => {
                const item = named(there, id);
                return { touched: [], ops: [{ op: "duplicate", id: item.id }], say: `Copy of ${item.title}` };
            }),
        "item.copyLook": ({ from, to, ...shape }: Shape & { from: string; to: "same-kind" | string[] }) =>
            changeBy(shape, (there) => {
                const item = named(there, from);
                const values = lookValues(there.edit, item);
                const touched =
                    to === "same-kind"
                        ? there.items.filter((other) => other.kind === item.kind && other.id !== from)
                        : to.map((id) => named(there, id));

                if (touched.length === 0) {
                    throw new Error("There is no other element of this kind in the clip");
                }

                return {
                    touched,
                    ops: touched.flatMap((other) => setOps(other, values, there.edit)),
                    say: `Look of ${item.title} for ${touched.length === 1 ? "one more" : `${touched.length} more`}`,
                };
            }),
        "proposal.apart": ({ id, ...shape }: Shape & { id: string }) =>
            answered(() => doors.plan(shape, (state) => planApart(state, id), [id])),
    };
}
