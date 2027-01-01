import { existsSync } from "node:fs";
import { openProject } from "@app/recorder/lib/edit";
import { applyEdit } from "@app/recorder/lib/movie-client";
import { logger } from "@genesiscz/utils/logger";
import { type EditOp, type EditProject, projectPathFor, readProject } from "@genesiscz/utils/recording-editor/project";
import { type Clip, listClips } from "../clip";
import { clipFormat } from "../clip-context";
import { onClip } from "../clip-line";
import { type ClipState, commitOps, openClip } from "../clip-state";
import { plannedIn } from "../compilation/planned";
import { type Look, type LookRole, lookOf, lookOps, roleOf, roleWord } from "../copy-look";
import { playedOnceUs } from "../edit-music";
import { takeState } from "../edit-takes";
import { readFacts } from "../facts";
import type { AddedKind } from "../item-kinds";
import { addOps, valuesOf } from "../item-make";
import { type EditItem, isLine, itemsOf, type LayerTo, orderOps, removeItemOps, setOps, type Values } from "../items";
import { faceEditPath } from "../paths";
import type { Proposal, ProposalsFile } from "../proposals";
import { readProposals } from "../proposals";
import { planApart } from "../tune";
import type { LookTargets } from "./item-protocol";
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
async function seen(clip: Clip, state: ClipState): Promise<Opened> {
    const { edit, file, input, movie } = state;
    const planned = plannedIn(clip, edit);
    const musicUs = await playedOnceUs(movie, edit);
    return { state, edit, items: itemsOf(edit, { file, planned, canvas: input.context.canvas, musicUs }) };
}

/** The edit and the list of a clip, also of one that was never scanned. `movie`: its own, or the path of a shape. */
export async function opened(clip: Clip, movie: string = clip.movie): Promise<Opened> {
    if (readFacts(clip.movie)) {
        return await seen(clip, await openClip(movie));
    }

    const { project } = await openProject(movie);
    const planned = plannedIn(clip, project);
    const canvas = clipFormat(project).full;
    const context = { file: readProposals(movie), planned, canvas, musicUs: await playedOnceUs(movie, project) };
    return { state: null, edit: project, items: itemsOf(project, context) };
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
/** Which other elements of a clip "the same kind" are. Inside one clip the hook is a text like the others. */
function ofRole({ edit, state, items }: Opened, role: LookRole, isOneClip: boolean): EditItem[] {
    const same = (other: LookRole) => (isOneClip && other === "hook" ? "text" : other);
    return items.filter((item) => same(roleOf(item, edit, state?.file.proposals ?? [])) === same(role));
}

/**
 * A clip as its files have it, read and nothing written: the count of what a look would reach must cost one read for each
 * clip, and must not prepare a shape that nobody opened. A shape without an edit of its own counts as the clip.
 */
function saved(clip: Clip, format: string | undefined): Opened | null {
    const face = format ? faceEditPath(clip.id, format) : null;
    const isFace = face !== null && existsSync(face);
    const movie = isFace ? face : clip.movie;
    const path = isFace ? face : projectPathFor(movie);

    if (!existsSync(path)) {
        return null;
    }

    const edit = readProject(path);
    const canvas = clipFormat(edit).full;
    const file = readProposals(movie);
    return { state: null, edit, items: itemsOf(edit, { file, planned: plannedIn(clip, edit), canvas }) };
}

/** How many elements of this role each other clip has. A compilation is a video and takes no look from a clip. */
function takersOf(from: string, role: LookRole, format: string | undefined): { clipId: string; count: number }[] {
    return listClips()
        .filter(({ id, origin }) => id !== from && origin?.kind !== "compilation")
        .map((clip) => {
            try {
                const there = saved(clip, format);
                return { clipId: clip.id, count: there ? ofRole(there, role, false).length : 0 };
            } catch (error) {
                logger.info({ clipId: clip.id, error }, "a clip could not be read for the count of a look");
                return { clipId: clip.id, count: 0 };
            }
        });
}

function lookChange(look: Look, touched: readonly EditItem[], { edit }: Opened, title: string): HandChange {
    return {
        touched,
        ops: touched.flatMap((other) => lookOps(look, other, edit)),
        say: `Look of ${title} for ${touched.length === 1 ? "one more" : `${touched.length} more`}`,
    };
}

/** What one copy gave to another clip: how many elements, or why none. */
interface Copied {
    clipId: string;
    count: number;
    why: string | null;
}

export function itemHandlers(parts: DoorParts) {
    const { clipOf, changed } = parts;
    const doors = shapeDoors(parts);
    const now = async (shape: Shape): Promise<Opened> => {
        const clip = clipOf(shape.clipId);
        return shape.format && readFacts(clip.movie) ? seen(clip, await doors.state(shape)) : opened(clip);
    };
    /** One change of one clip, which is one step of its Undo. */
    const commit = async (shape: Shape, plan: (now: Opened) => HandChange, ofClip = false) => {
        const clip = clipOf(shape.clipId);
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
        return { before, warnings };
    };
    const changeBy = ({ clipId, format }: Shape, plan: (now: Opened) => HandChange, ofClip = false) =>
        answered(async () => {
            const shape = { clipId, format };
            const { before, warnings } = await commit(shape, plan, ofClip);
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

    /** The look in one more clip. A clip that cannot take it says why, and the others get it all the same. */
    const give = async (shape: Shape, { look, role, title }: { look: Look; role: LookRole; title: string }) => {
        const { clipId } = shape;

        try {
            let count = 0;
            await commit(shape, (there) => {
                const touched = ofRole(there, role, false);
                count = touched.length;

                if (count === 0) {
                    throw new Error(`This clip has no ${roleWord(role)}`);
                }

                return lookChange(look, touched, there, title);
            });
            changed({ what: "clip", id: clipId });
            return { clipId, count, why: null };
        } catch (error) {
            logger.info({ ...shape, role, error }, "a copied look did not reach a clip");
            return { clipId, count: 0, why: error instanceof Error ? error.message : String(error) };
        }
    };
    /** The other clips get it in the shape that is on the screen here. */
    const copyToClips = (shape: Shape, from: string, clips: readonly string[]) =>
        answered(async () => {
            const here = await now(shape);
            const item = named(here, from);
            const look = lookOf(here.edit, item, true);
            const role = roleOf(item, here.edit, here.state?.file.proposals ?? []);
            const copied: Copied[] = [];

            for (const clipId of new Set(clips)) {
                if (clipId !== shape.clipId) {
                    copied.push(await give({ clipId, format: shape.format }, { look, role, title: item.title }));
                }
            }

            return { ...(await doors.answer(shape, [])), items: here.items, made: null, copied };
        });

    return {
        "item.list": (shape: Shape) => answered(async () => ({ items: (await now(shape)).items })),
        "item.set": ({ values, ...at }: Shape & { id: string; values: Values }) =>
            changeItem(at, (item, { edit }) => ({ ops: setOps(item, values, edit), say: `Change of ${item.title}` })),
        "item.remove": (at: Shape & { id: string }) =>
            changeItem(at, (item) => ({ ops: removeItemOps(item), say: `Take Out ${item.title}`, removed: true })),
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
        "item.takers": ({ from, ...shape }: Shape & { from: string }) =>
            answered(async () => {
                const here = await now(shape);
                const role = roleOf(named(here, from), here.edit, here.state?.file.proposals ?? []);
                return { word: roleWord(role), clips: takersOf(shape.clipId, role, shape.format) };
            }),
        "item.copyLook": ({ from, to, ...shape }: Shape & { from: string; to: LookTargets }) => {
            if (typeof to === "object" && "clips" in to) {
                return copyToClips(shape, from, to.clips);
            }

            return changeBy(shape, (there) => {
                const item = named(there, from);
                const role = roleOf(item, there.edit, there.state?.file.proposals ?? []);
                const touched =
                    to === "same-kind"
                        ? ofRole(there, role, true).filter(({ id }) => id !== item.id)
                        : to.map((id) => named(there, id));

                if (touched.length === 0) {
                    throw new Error("There is no other element of this kind in the clip");
                }

                return lookChange(lookOf(there.edit, item), touched, there, item.title);
            });
        },
        "proposal.apart": ({ id, ...shape }: Shape & { id: string }) =>
            answered(() => doors.plan(shape, (state) => planApart(state, id), [id])),
    };
}
