import { hashOf } from "@genesiscz/utils/ai/media/order";
import type { EditOp, EditTextNote } from "@genesiscz/utils/recording-editor/project";
import { isClock } from "../clock";
import { isLayout } from "../director";
import { CAPTION_EFFECTS } from "../look";
import { type MadeItem, SETTING } from "../made-item";
import type { ParamValues } from "../params";
import type { Proposal, ProposalsFile, TunedEntry } from "../proposals";
import { momentOf, momentOfEntry, sameMoment } from "../stage";
import type { FaceRecord } from "./face-record";

/**
 * The list of a clip in another shape. Some of its effects come along from the clip and follow it. What somebody chose about
 * an effect in this shape is his answer for this shape, and the clip has no part in it any more.
 */

/** What an operation puts on the canvas. Everything else belongs to the movie, and the clip's own edit has it. */
export const standsOnCanvas = (op: EditOp): boolean =>
    op.op === "text" || op.op === "look" || op.op === "layerAdd" || (op.op === "zoom" && op.target === "canvas");

/** The settings of a shape are its own, so the ones of the clip do not come along. */
const ofTheShape = (op: EditOp) => standsOnCanvas(op) || op.op === "frame" || op.op === "captions";
const onTheMovie = ({ kind, item }: MadeItem) =>
    kind !== "text" && kind !== "layer" && kind !== SETTING && !(kind === "zoom" && item.target === "canvas");

/** What of an effect belongs to the movie: its zooms on the picture, its cuts, its sounds. */
export const movieOps = ({ ops }: Pick<Proposal, "ops">): EditOp[] => ops.filter((op) => !ofTheShape(op));
export const movieItems = (items: readonly MadeItem[] | undefined): MadeItem[] => (items ?? []).filter(onTheMovie);

/** A cut, another speed or a tone over a word is one thing in every shape of a clip, so it lies in the clip itself. */
export const belongsToClip = ({ ops }: Pick<Proposal, "ops">): boolean =>
    ops.some((op) => isClock(op) || op.op === "audioMute");

/** What a person decides about an effect. Where it stands and how it is drawn follows from that. */
export const choiceOf = ({ variant, tuned, byHand, apart, changedInEditor }: Proposal): string =>
    hashOf({
        variant: variant ?? null,
        tuned: tuned ?? null,
        byHand: byHand ?? false,
        apart: apart ?? false,
        changedInEditor: changedInEditor ?? false,
    });

export interface Decided {
    /** Accepted or dropped in this shape, and not only taken along from the clip. */
    here: Proposal[];
    /** Effects of the clip that somebody took out here. */
    out: string[];
}

export function decidedHere(
    own: ProposalsFile | undefined,
    { follows, out }: Pick<FaceRecord, "follows" | "out">
): Decided {
    if (!own) {
        return { here: [], out: [...out] };
    }

    const stands = new Set(own.proposals.filter(({ state }) => state === "accepted").map(({ id }) => id));
    const cameAlong = (item: Proposal) => item.state === "accepted" && follows[item.id] === choiceOf(item);
    return {
        here: own.proposals.filter((item) => item.state !== "proposed" && !cameAlong(item)),
        out: [...new Set([...out, ...Object.keys(follows)])].filter((id) => !stands.has(id)),
    };
}

/** An effect that comes along from the clip as it is, and what it has in the edit of this shape. */
export interface Along {
    proposal: Proposal;
    made: MadeItem[];
    /** Values that only this shape has: a page has to know them, or its first change would jump. */
    values?: ParamValues;
}

/** The effects of the clip that put nothing on the canvas: a zoom on his face, a cut, a tone over a word. */
export const alongOf = ({ proposals, made }: Pick<ProposalsFile, "proposals" | "made">): Along[] =>
    proposals
        .filter(
            (item) =>
                item.state === "accepted" &&
                !isLayout(item.effect) &&
                !CAPTION_EFFECTS.has(item.effect) &&
                !item.ops.some(standsOnCanvas) &&
                movieOps(item).length > 0
        )
        .map((proposal) => ({ proposal, made: movieItems(made?.[proposal.id]) }));

const textOp = (note: EditTextNote): EditOp => ({
    ...{ op: "text", text: note.text, from: note.startUs / 1e6, to: note.endUs / 1e6 },
    ...{ x: note.x, y: note.y, size: note.size, look: note.look },
});

/** The captions of the clip as they stand in this shape. `share`: their letters here against the letters in the clip. */
export function captionsAlong(proposal: Proposal, texts: readonly EditTextNote[], share: number): Along {
    const [first] = texts;
    const known = { ...proposal.values, ...proposal.tuned }.size;
    const size = Math.round((typeof known === "number" ? known : 1) * share * 20) / 20;
    const values: ParamValues = first ? { place: { x: first.x, y: first.y }, size } : {};
    return {
        proposal: {
            ...proposal,
            variants: undefined,
            ops: [...proposal.ops.filter(({ op }) => op === "look"), ...texts.map(textOp)],
            values: { ...proposal.values, ...values },
        },
        made: texts.map((note) => ({ kind: "text", id: note.id, item: { ...note } })),
        values,
    };
}

const isCaptions = (id: string) => [...CAPTION_EFFECTS].some((effect) => id.startsWith(`${effect}-`));

/** A choice about a shape that its list and its record hold. */
export interface Chosen {
    file: ProposalsFile;
    record: FaceRecord;
    /** Texts that go out of the edit with it. */
    texts?: string[];
}

/** Nobody has said anything about the captions of this shape: they come from the clip again, or none are wanted here. */
export function captionsBack({ file, record }: Chosen, show: boolean): Chosen {
    const { captions: _captions, ...look } = file.look ?? {};
    const own = file.proposals.filter(
        ({ id, effect }) => CAPTION_EFFECTS.has(effect) && record.follows[id] === undefined
    );
    return {
        texts: own.flatMap(({ id }) =>
            (file.made?.[id] ?? []).flatMap((item) => (item.kind === "text" ? [item.id] : []))
        ),
        file: {
            ...file,
            look: show ? look : { ...look, captions: false },
            proposals: file.proposals.filter(({ effect }) => !CAPTION_EFFECTS.has(effect)),
            tuned: file.tuned?.filter(({ effect }) => !CAPTION_EFFECTS.has(effect)),
        },
        record: {
            ...record,
            follows: Object.fromEntries(Object.entries(record.follows).filter(([id]) => !isCaptions(id))),
            out: record.out.filter((id) => !isCaptions(id)),
        },
    };
}

/** Somebody chose captions in this shape, or took them out here. */
export const hasCaptionsHere = ({ here, out }: Decided, own: ProposalsFile | undefined): boolean =>
    here.some(({ effect }) => CAPTION_EFFECTS.has(effect)) || out.some(isCaptions) || own?.look?.captions === false;

/** An effect that only comes along, so the clip says at every build whether it is still there. */
const isAlong = ({ effect, ops }: Proposal) => CAPTION_EFFECTS.has(effect) || !ops.some(standsOnCanvas);

const entryOf = (item: Proposal, more: ParamValues = {}): TunedEntry[] => {
    const values = { ...item.tuned, ...more };
    return Object.keys(values).length > 0 || item.byHand
        ? [{ effect: item.effect, momentSec: momentOf(item), values, ...(item.byHand ? { added: true } : {}) }]
        : [];
};

/** The whole list of a shape, and what of it came along. */
export function listOfShape({
    movie,
    own,
    decided: { here, out },
    laid,
    along,
}: {
    /** The path that names the shape. */
    movie: string;
    own: ProposalsFile | undefined;
    decided: Decided;
    /** What the director laid out. Null when somebody changed the canvas: then the list keeps what it says about it. */
    laid: Pick<ProposalsFile, "proposals" | "made"> | null;
    along: readonly Along[];
}): { file: ProposalsFile; follows: FaceRecord["follows"]; out: string[] } {
    const known = own?.proposals ?? [];
    const isHere = (item: Proposal) => here.some((other) => other.id === item.id);
    const stands =
        laid?.proposals ?? known.filter((item) => item.state !== "proposed" && (isHere(item) || !isAlong(item)));
    const came = along.filter(
        ({ proposal }) => !out.includes(proposal.id) && !stands.some((item) => sameMoment(item, proposal))
    );
    const decided = [...stands, ...came.map(({ proposal }) => proposal)];
    const open = known.filter((item) => item.state === "proposed" && !decided.some((other) => sameMoment(other, item)));
    const following = decided.filter((item) => item.state === "accepted" && !isHere(item));
    const isFollowing = (entry: TunedEntry) => following.some((item) => sameMoment(momentOfEntry(entry), item));
    const tuned = [
        ...(own?.tuned ?? []).filter((entry) => !isFollowing(entry)),
        ...following.flatMap((item) => entryOf(item, along.find(({ proposal }) => proposal === item)?.values)),
    ];
    const ids = new Set(decided.map(({ id }) => id));
    const made = Object.fromEntries(
        [
            ...Object.entries(own?.made ?? {}),
            ...Object.entries(laid?.made ?? {}),
            ...came.map((item) => [item.proposal.id, item.made] as const),
        ].filter(([id]) => ids.has(id))
    );
    return {
        file: {
            ...(own ?? { version: 1 }),
            movie,
            proposals: [...decided, ...open],
            made,
            ...(tuned.length > 0 || own?.tuned ? { tuned } : {}),
        },
        follows: Object.fromEntries(following.map((item) => [item.id, choiceOf(item)])),
        out,
    };
}
