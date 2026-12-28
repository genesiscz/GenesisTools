import { computeEdit } from "@app/recorder/lib/edit";
import { mapStrings } from "@genesiscz/utils/object";
import type { FrameFormat } from "@genesiscz/utils/recording-editor/formats";
import { type EditProject, editProjectSchema } from "@genesiscz/utils/recording-editor/project";
import { fights } from "../claims";
import { worksIn } from "../clip-format";
import { type ClipState, stateOf } from "../clip-state";
import { EFFECTS, isLayout, sameVersion } from "../director";
import { madeItems } from "../edit-takes";
import { layoutEffectOf } from "../effects/layout-of";
import { CAPTION_EFFECTS } from "../look";
import type { ParamValues } from "../params";
import type { Proposal, ProposalsFile } from "../proposals";
import { momentOf, type Stage, sameMoment, setStage } from "../stage";
import { type Decided, movieItems, movieOps, standsOnCanvas } from "./face-list";
import { type HomeEdit, type Laid, onCanvas } from "./faces";

/**
 * The director for a clip in another shape than its own. The cuts, the words and the sound are the clip's. What stands on
 * the picture is worked out anew for this shape: its own layout, and each effect that is in the clip, at the same moment.
 */

export interface Directed extends Laid {
    /** The list of this shape: what stands in the edit, and what was dropped here. */
    file: ProposalsFile;
    /** Effects of the clip that find no place in this shape, in words for a person. */
    left: string[];
}

/** The values of a control hold in every shape, but a place on the canvas was chosen for one. */
function carried(effect: string, values: ParamValues): ParamValues {
    const params = EFFECTS.find(({ id }) => id === effect)?.params ?? [];
    const ofCanvas = params.filter(
        ({ kind, ...param }) => kind === "place" || ("of" in param && param.of === "canvas")
    );
    return Object.fromEntries(Object.entries(values).filter(([id]) => !ofCanvas.some((param) => param.id === id)));
}

/** The words that somebody wrote into the texts of an effect in the clip's own edit. */
function withHisWords(
    proposal: Proposal,
    { of: home, list, edit }: { of: Proposal; list: ProposalsFile; edit: EditProject }
) {
    const items = home.changedInEditor ? (list.made?.[home.id] ?? []).filter(({ kind }) => kind === "text") : [];
    const texts = items.map(({ id }) => edit.texts?.find((text) => text.id === id)?.text);
    let at = 0;
    return {
        ...proposal,
        ops: proposal.ops.map((op) => (op.op === "text" ? { ...op, text: texts[at++] ?? op.text } : op)),
    };
}

/** An effect in this shape, or why it cannot be there. `isHere`: somebody chose it, or its values, in this shape. */
function madeHere(
    stage: Stage,
    { item, isHere, ...state }: { item: Proposal; isHere: boolean; list: ProposalsFile; edit: EditProject }
): Proposal | string {
    const effect = EFFECTS.find(({ id }) => id === item.effect);

    if (!effect) {
        return `No effect ${item.effect}`;
    }

    const entry = state.list.tuned?.find((other) => sameMoment({ ...other, atSec: other.momentSec }, item));
    const values = isHere
        ? (entry?.values ?? item.tuned ?? {})
        : carried(item.effect, { ...entry?.values, ...item.tuned });
    const added = item.byHand ? { added: true as const } : {};
    const now = stage.one(effect, { effect: item.effect, momentSec: momentOf(item), values, ...added });

    if ("refused" in now) {
        // What he chose for this shape stays as it was, and is not lost because the clip was cut.
        return isHere ? { ...item, ops: item.ops.filter(standsOnCanvas) } : `${effect.title}: ${now.refused}`;
    }

    const version = sameVersion(now, item.variant);
    const own = isHere ? version : withHisWords(version, { of: item, ...state });
    return { ...own, id: item.id, ops: own.ops.filter(standsOnCanvas), variants: undefined, state: "accepted" };
}

/**
 * The editor gives each new thing a random id. The same clip laid out twice has to be the same edit, or every build would
 * render it again, so what is new is counted instead.
 */
function withSteadyIds(before: EditProject, after: EditProject): EditProject {
    const listsOf = ({ layers, texts, zooms }: EditProject) => ({ layer: layers?.media, text: texts, zoom: zooms });
    const known = new Set(Object.values(listsOf(before)).flatMap((list) => list?.map(({ id }) => id) ?? []));
    const names = new Map(
        Object.entries(listsOf(after)).flatMap(([kind, list]) =>
            (list ?? [])
                .filter(({ id }) => !known.has(id))
                .map(({ id }, index): [string, string] => [id, `here-${kind}-${index}`])
        )
    );
    return editProjectSchema.parse(mapStrings(after, (text) => names.get(text) ?? text));
}
/**
 * Lays out a clip for a shape. `base`: its edit in this shape before anything stands on the canvas. `own`: what somebody
 * chose in this shape before. Nothing is written. Null when no layout is made for the shape.
 */
export async function directFace({
    path,
    base,
    home,
    own,
    decided: { here, out },
    format,
}: {
    /** The path that names the shape (paths.ts). */
    path: string;
    base: EditProject;
    /** The clip's own edit and list. */
    home: HomeEdit & { list: ProposalsFile | undefined };
    own: ProposalsFile | undefined;
    decided: Decided;
    format: FrameFormat;
}): Promise<Directed | null> {
    const layout = layoutEffectOf(format.id);

    if (!layout) {
        return null;
    }

    const before: ProposalsFile = own ?? { version: 1, movie: path, proposals: [] };
    // The captions stand in the edit that it starts with, unless somebody chose other ones here.
    const decided = here;
    const state = await stateOf({ movie: path, edit: base, file: { ...before, proposals: decided } });
    const kept: Proposal[] = [];
    const left: string[] = [];
    const stageNow = () => stageWith(state, [...decided.filter(({ state }) => state === "dropped"), ...kept]);
    let stage = stageNow();
    const isDecided = (proposal: Proposal) => decided.some((item) => sameMoment(item, proposal));
    const [laid] = decided.some(({ effect, state }) => effect === layout.id && state === "dropped")
        ? []
        : stage.found(layout);

    if (laid && !out.includes(laid.id)) {
        kept.push({ ...laid, state: "accepted" });
    }

    const list = home.list ?? { version: 1, movie: path, proposals: [] };
    const chosenHere = decided.filter(({ state, effect }) => state === "accepted" && !isLayout(effect));
    const inClip = [
        ...chosenHere.filter(({ ops }) => ops.some(standsOnCanvas)).map((item) => ({ item, isHere: true })),
        ...list.proposals
            .filter(
                (item) =>
                    item.state === "accepted" &&
                    !item.apart &&
                    !out.includes(item.id) &&
                    !isLayout(item.effect) &&
                    !CAPTION_EFFECTS.has(item.effect) &&
                    item.ops.some(standsOnCanvas) &&
                    !isDecided(item)
            )
            .map((item) => ({ item, isHere: false })),
    ];
    const itemsOf = (id: string, isHere: boolean) => movieItems((isHere ? before : list).made?.[id]);
    const besides = new Map<string, Proposal["ops"]>();

    for (const { item, isHere } of inClip) {
        const effect = EFFECTS.find(({ id }) => id === item.effect);

        if (effect && !worksIn(effect, format.id)) {
            left.push(`${effect.title}: it is made for another shape of the picture`);
            continue;
        }

        const made = madeHere(stage, { item, isHere, list: isHere ? before : list, edit: home.edit });

        if (typeof made === "string") {
            left.push(made);
        } else if (kept.some((other) => !isLayout(other.effect) && fights(made, other))) {
            left.push(`${effect?.title ?? item.effect}: something else stands there in this shape`);
        } else if (made.ops.length > 0) {
            kept.push(made);
            besides.set(made.id, movieOps(item));
            // The next one keeps off this one.
            stage = stageNow();
        }
    }

    const ops = kept.flatMap((proposal) => proposal.ops);
    const { project: laidOut } = await computeEdit({ project: base, ops, fresh: true });
    const project = withSteadyIds(base, laidOut);
    const items = madeItems(kept, base, project);
    const onlyMovie = chosenHere.filter(({ ops: own }) => !own.some(standsOnCanvas));
    const isFromHere = (id: string) => chosenHere.some((item) => item.id === id);
    return {
        canvas: onCanvas(project, [...home.captions]),
        looks: project.looks,
        file: {
            ...before,
            proposals: [
                // What an effect does to the movie comes with the edit; the list has to know that it belongs to it.
                ...kept.map((item) => ({ ...item, ops: [...(besides.get(item.id) ?? []), ...item.ops] })),
                ...onlyMovie,
                ...decided.filter(({ state }) => state === "dropped"),
            ],
            made: Object.fromEntries([
                ...kept.map(({ id }) => [id, [...itemsOf(id, isFromHere(id)), ...(items.get(id) ?? [])]]),
                ...onlyMovie.map(({ id }) => [id, before.made?.[id] ?? []]),
            ]),
        },
        left,
    };
}

const stageWith = ({ input }: ClipState, previous: Proposal[]): Stage => setStage({ ...input, previous });
