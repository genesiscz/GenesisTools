import { basename, extname } from "node:path";
import { readTranscriptSegments } from "@app/recorder/lib/edit";
import { transitionJoins } from "@genesiscz/utils/recording-editor/fx";
import { layerOrderOf, type MediaLayer } from "@genesiscz/utils/recording-editor/layers";
import {
    type EditOp,
    type EditProject,
    editOpSchema,
    transcriptFixKey,
    transcriptLines,
} from "@genesiscz/utils/recording-editor/project";
import type { Box } from "./facts";
import { type ItemKey, movementOf } from "./item-keys";
import { CAPTION_EFFECTS } from "./look";
import type { ItemKind } from "./made-item";
import { textBox } from "./place-text";
import type { ProposalsFile } from "./proposals";

/**
 * Every element of an edit under one shape: what it is, when and where it stands, and who made it. The one place that
 * knows which operation of the editor changes, takes out or moves an element of each kind.
 */

export interface EditItem {
    id: string;
    kind: ItemKind | "caption" | "piece" | "transition" | "music";
    title: string;
    /** Seconds of the source movie. */
    fromSec: number;
    toSec: number;
    /** 0..1: of the canvas for texts and layers, of the source picture for zooms, shapes and hidden parts. */
    box: Box | null;
    /** `from`: the effect that a person took apart, so its elements can be listed under it. */
    by: { who: "you"; from?: string } | { who: "effect"; proposal: string } | { who: "plan" };
    /** Of an element of the person: how it moves. Its box is then the one at its first key. */
    keys?: ItemKey[];
    /** Degrees, clockwise, that it is turned without keys. */
    turn?: number;
    /** Of a zoom that goes into the finished picture: its box counts there, and not on the source picture. */
    space?: "canvas";
    /** The one that lies on top has the largest number. */
    depth: number;
    /** The style of the library that a text is drawn in, also when its own copy was changed since. A style for notes makes it a note. */
    look?: string;
}

/** What an element is drawn over. A layer and a text also add their own place among their kind. */
const DEPTH = {
    piece: 0,
    voiceover: 0,
    music: 0,
    mute: 0,
    transition: 1,
    zoom: 2,
    redaction: 3,
    shape: 4,
    layer: 10,
    caption: 1000,
    text: 2000,
};

export interface ItemContext {
    file?: Pick<ProposalsFile, "proposals" | "made">;
    /** By item id: what the plan of a compilation wrote. */
    planned?: Readonly<Record<string, unknown>>;
    canvas?: { width: number; height: number };
    /** How long music that plays once is heard. The edit names its file and not its length. */
    musicUs?: number;
}

const sec = (us: number) => Math.round(us / 1000) / 1000;
/** The name of an element that has no name of its own, as a person reads it: "Arrow", "Blur". */
const named = (kind: string) => kind.charAt(0).toUpperCase() + kind.slice(1);
const short = (text: string) => {
    const [line = ""] = text.split("\n");
    return line.length > 40 ? `${line.slice(0, 39)}…` : line;
};

/** The accepted proposal that wrote each element, and whether a person took it apart. */
function makersOf({ proposals, made = {} }: Pick<ProposalsFile, "proposals" | "made">) {
    const makers = new Map<string, { proposal: string; effect: string; apart: boolean }>();

    for (const item of proposals) {
        if (item.state !== "accepted") {
            continue;
        }

        for (const { id } of made[item.id] ?? []) {
            makers.set(id, { proposal: item.id, effect: item.effect, apart: Boolean(item.apart) });
        }
    }

    return makers;
}

function centred(x: number, y: number, side: number): Box {
    const half = side / 2;
    return {
        x: Math.max(0, Math.min(1 - side, x - half)),
        y: Math.max(0, Math.min(1 - side, y - half)),
        width: side,
        height: side,
    };
}

/** Its height follows from the part of the movie that it shows; another file's shape is not known here. */
function layerBox(layer: MediaLayer, edit: EditProject, canvas: ItemContext["canvas"]): Box | null {
    if (layer.source !== "movie" || layer.behind === "person" || !canvas) {
        return null;
    }

    const crop = layer.crop ?? { width: 1, height: 1 };
    const shape = layer.shape ? 1 : (crop.height * edit.source.height) / (crop.width * edit.source.width);
    const height = (layer.width * canvas.width * shape) / canvas.height;
    return { x: layer.x - layer.width / 2, y: layer.y - height / 2, width: layer.width, height };
}

type Row = Omit<EditItem, "by">;

const NO_MOVEMENT: Pick<Row, "keys" | "turn"> & { first?: ItemKey } = {};

/** What a row says about the movement of its element, and where it stands first. */
function movementRow(edit: EditProject, id: string): typeof NO_MOVEMENT {
    const { own, keys = [] } = movementOf(edit, id) ?? {};
    return { ...(keys.length > 0 ? { keys, first: keys[0] } : {}), ...(own?.turn ? { turn: own.turn } : {}) };
}

function textRows(edit: EditProject, canvas: ItemContext["canvas"], captions: ReadonlySet<string>): Row[] {
    const looks = new Map(Object.entries(edit.looks ?? {}));
    return (edit.texts ?? []).map((note, index) => {
        const kind = captions.has(note.id) ? "caption" : "text";
        const { first, ...movement } = kind === "text" ? movementRow(edit, note.id) : NO_MOVEMENT;
        const { x, y, size } = first ?? note;
        return {
            id: note.id,
            kind,
            title: short(note.text),
            fromSec: sec(note.startUs),
            toSec: sec(note.endUs),
            box: textBox({ ...note, size }, { x, y }, canvas, looks),
            ...movement,
            depth: DEPTH[kind] + index,
            ...(note.look ? { look: edit.looks?.[note.look]?.from?.style ?? note.look } : {}),
        };
    });
}

/** The spoken lines that the editor draws by itself, while its captions are on. */
function lineRows(edit: EditProject): Row[] {
    if (!edit.captions?.show) {
        return [];
    }

    const segments = readTranscriptSegments(edit);

    if (segments.length === 0) {
        return [];
    }

    return transcriptLines({ segments }, edit).map((line, index) => ({
        id: `line-${transcriptFixKey(line.from)}`,
        kind: "caption",
        title: short(line.text),
        fromSec: line.from,
        toSec: line.to,
        box: null,
        depth: DEPTH.caption + index,
    }));
}

function layerRows(edit: EditProject, canvas: ItemContext["canvas"]): Row[] {
    const media = new Map((edit.layers?.media ?? []).map((layer) => [layer.id, layer]));
    return layerOrderOf(edit).map(({ id }, index) => {
        const layer = media.get(id);
        const { first, ...movement } = movementRow(edit, id);
        const { x, y, size: width } = first ?? { x: layer?.x ?? 0.5, y: layer?.y ?? 0.5, size: layer?.width ?? 0 };
        return {
            id,
            kind: "layer",
            title: layer ? (layer.name ?? basename(layer.file)) : "Camera",
            fromSec: layer ? sec(layer.startUs) : 0,
            toSec: sec(layer ? layer.endUs : edit.source.durationUs),
            box: layer ? layerBox({ ...layer, x, y, width }, edit, canvas) : null,
            ...movement,
            depth: DEPTH.layer + index,
        };
    });
}

function pictureRows(edit: EditProject): Row[] {
    const zooms = edit.zooms.map((zoom): Row => {
        const { first, ...movement } = movementRow(edit, zoom.id);
        const { x, y, size: scale } = first ?? { x: zoom.focusX, y: zoom.focusY, size: zoom.scale };
        return {
            id: zoom.id,
            kind: "zoom",
            title: `Zoom ${Math.round(zoom.scale * 100) / 100}x`,
            fromSec: sec(zoom.startUs),
            toSec: sec(zoom.endUs),
            box: zoom.mode === "follow" ? null : centred(x, y, 1 / scale),
            ...movement,
            ...(zoom.target === "canvas" ? { space: "canvas" as const } : {}),
            depth: DEPTH.zoom,
        };
    });
    const hidden = (edit.redactions ?? []).map(
        (part): Row => ({
            id: part.id,
            kind: "redaction",
            title: part.label ?? named(part.style),
            fromSec: sec(part.startUs),
            toSec: sec(part.endUs),
            box: { x: part.x, y: part.y, width: part.width, height: part.height },
            depth: DEPTH.redaction,
        })
    );
    const shapes = (edit.shapes ?? []).map(
        (shape, index): Row => ({
            id: shape.id,
            kind: "shape",
            title: named(shape.kind),
            fromSec: sec(shape.startUs),
            toSec: sec(shape.endUs),
            box: {
                x: Math.min(shape.x1, shape.x2),
                y: Math.min(shape.y1, shape.y2),
                width: Math.abs(shape.x2 - shape.x1),
                height: Math.abs(shape.y2 - shape.y1),
            },
            depth: DEPTH.shape + index / 100,
        })
    );
    return [...zooms, ...hidden, ...shapes];
}

/** Where a sound ends that begins at `fromUs` and plays on over the cuts. */
function soundEnd({ clips }: EditProject, fromUs: number, lengthUs: number): number {
    let left = lengthUs;
    let end = fromUs;

    for (const clip of clips) {
        if (clip.toUs <= fromUs) {
            continue;
        }

        const start = Math.max(clip.fromUs, fromUs);
        const plays = (clip.toUs - start) / clip.speed;

        if (plays >= left) {
            return start + left * clip.speed;
        }

        left -= plays;
        end = clip.toUs;
    }

    return end;
}

/** The music under the clip: to its end, or for as long as one pass plays. An edit has one, so its name is its id. */
const MUSIC_ID = "music";

function musicRows(edit: EditProject, musicUs?: number): Row[] {
    const { audio, clips } = edit;
    const { music } = audio;
    const [first, last] = [clips[0], clips.at(-1)];

    if (!music || !first || !last) {
        return [];
    }

    return [
        {
            id: MUSIC_ID,
            kind: "music",
            title: basename(music.file, extname(music.file)),
            fromSec: sec(first.fromUs),
            toSec: sec(musicUs === undefined ? last.toUs : soundEnd(edit, first.fromUs, musicUs)),
            box: null,
            depth: DEPTH.music,
        },
    ];
}

function soundRows(edit: EditProject, musicUs?: number): Row[] {
    const voiceovers = (edit.audio.voiceovers ?? []).map(
        (item): Row => ({
            id: item.id,
            kind: "voiceover",
            title: item.label ?? basename(item.file),
            fromSec: sec(item.atUs),
            toSec: sec(soundEnd(edit, item.atUs, item.durationUs)),
            box: null,
            depth: DEPTH.voiceover,
        })
    );
    // A muted part has its id inside its lane, so both together name it (edit-takes.ts).
    const mutes = (edit.audio.lanes ?? []).flatMap((lane) =>
        (lane.mutedRanges ?? []).map(
            (part): Row => ({
                id: `${lane.id}/${part.id}`,
                kind: "mute",
                title: `Muted ${lane.name ?? lane.id}`,
                fromSec: sec(part.startUs),
                toSec: sec(part.endUs),
                box: null,
                depth: DEPTH.mute,
            })
        )
    );
    return [...musicRows(edit, musicUs), ...voiceovers, ...mutes];
}

function cutRows(edit: EditProject): Row[] {
    const pieces = edit.clips.map(
        (clip, index): Row => ({
            id: clip.id,
            kind: "piece",
            title: `Piece ${index + 1}`,
            fromSec: sec(clip.fromUs),
            toSec: sec(clip.toUs),
            box: null,
            depth: DEPTH.piece,
        })
    );
    const played = new Map(transitionJoins(edit).map((join) => [join.clip, join.look]));
    const joins = edit.clips.slice(1).flatMap((clip): Row[] => {
        const look = played.get(clip.id);

        if (!look || look === "cut") {
            return [];
        }

        return [
            {
                id: `join-${clip.id}`,
                kind: "transition",
                title: look,
                fromSec: sec(clip.fromUs),
                toSec: sec(clip.fromUs),
                box: null,
                depth: DEPTH.transition,
            },
        ];
    });
    return [...pieces, ...joins];
}

export function itemsOf(edit: EditProject, { file, planned = {}, canvas, musicUs }: ItemContext = {}): EditItem[] {
    const makers = makersOf(file ?? { proposals: [] });
    const captions = new Set([...makers].filter(([, { effect }]) => CAPTION_EFFECTS.has(effect)).map(([id]) => id));
    const rows = [
        ...cutRows(edit),
        ...pictureRows(edit),
        ...layerRows(edit, canvas),
        ...textRows(edit, canvas, captions),
        ...lineRows(edit),
        ...soundRows(edit, musicUs),
    ];
    return rows.map(({ keys, ...row }): EditItem => {
        const maker = makers.get(row.id);
        const movement = keys ? { keys } : {};

        if (row.id in planned) {
            return { ...row, ...movement, by: { who: "plan" } };
        }

        if (maker && !maker.apart) {
            return { ...row, by: { who: "effect", proposal: maker.proposal } };
        }

        return { ...row, ...movement, by: { who: "you", ...(maker ? { from: maker.proposal } : {}) } };
    });
}

export type Values = Readonly<Record<string, unknown>>;
export type LayerTo = "top" | "bottom" | "up" | "down" | number;

const TIMES = ["from", "to", "at", "by"];
/** A key goes through the editor's own operation for it: `values.key` is what `key` takes beside the id. */
const KEY_CHANGES = ["key", "unkey", "moveKey"];

/** Refuses a value that the editor has no field for, in the operation's own words. */
function opOf(op: Record<string, unknown>): EditOp {
    const parsed = editOpSchema.safeParse(op);

    if (!parsed.success) {
        const why = parsed.error.issues.map((issue) => `${issue.path.join(".") || "values"}: ${issue.message}`);
        throw new Error(`The editor cannot take this: ${why.join("; ")}`);
    }

    return parsed.data;
}

/** A change of time goes through the editor's own `retime`, the rest through the set operation of the kind. */
function timed(item: EditItem, values: Values, set: (rest: Values) => Record<string, unknown>): EditOp[] {
    const entries = Object.entries(values);
    const times = Object.fromEntries(entries.filter(([key]) => TIMES.includes(key)));
    const rest = Object.fromEntries(entries.filter(([key]) => !TIMES.includes(key) && !KEY_CHANGES.includes(key)));
    const keys = entries.filter(([key]) => KEY_CHANGES.includes(key));
    return [
        ...(Object.keys(times).length > 0 ? [opOf({ op: "retime", id: item.id, ...times })] : []),
        ...(Object.keys(rest).length > 0 ? [opOf(set(rest))] : []),
        ...keys.map(([op, value]) => opOf({ ...(typeof value === "object" ? value : {}), op, id: item.id })),
    ];
}

/** A caption line of the editor: the words as they were written down, and no text of its own. */
export const isLine = (item: Pick<EditItem, "id">): boolean => item.id.startsWith("line-");

/** Seconds of the line, from the key that its fix is saved under. */
const lineFrom = (item: EditItem) => Number(item.id.slice("line-".length)) / 1000;

/** An id for a look that one text has for itself, so that a change of it reaches no other text. */
function ownLookId(edit: EditProject, id?: string): string {
    const now = edit.texts?.find((note) => note.id === id)?.look;
    const isAlone = now?.startsWith("own-") && edit.texts?.filter((note) => note.look === now).length === 1;
    const taken = Object.keys(edit.looks ?? {}).flatMap((name) => /^own-(\d+)$/.exec(name)?.[1] ?? []);
    return now && isAlone ? now : `own-${Math.max(0, ...taken.map(Number)) + 1}`;
}

/** A whole look in the values becomes a look of the edit, and the text names it. */
export function withOwnLook(edit: EditProject, values: Values, id?: string): { ops: EditOp[]; values: Values } {
    if (typeof values.look !== "object" || values.look === null) {
        return { ops: [], values };
    }

    const look = ownLookId(edit, id);
    return { ops: [opOf({ op: "look", id: look, look: values.look })], values: { ...values, look } };
}

const textSet = (item: EditItem, given: Values, edit: EditProject) => {
    const { ops, values } = withOwnLook(edit, given, item.id);
    return [...ops, ...timed(item, values, (rest) => ({ op: "setText", id: item.id, ...rest }))];
};

function lineSet(item: EditItem, values: Values): EditOp[] {
    return [opOf({ op: "fixLine", from: lineFrom(item), ...values })];
}

interface Kind {
    set(item: EditItem, values: Values, edit: EditProject): EditOp[];
    remove(item: EditItem): EditOp[];
}

const KINDS: Record<EditItem["kind"], Kind> = {
    text: { set: textSet, remove: ({ id }) => [{ op: "untext", id }] },
    caption: {
        set: (item, values, edit) => (isLine(item) ? lineSet(item, values) : textSet(item, values, edit)),
        remove: (item) => (isLine(item) ? lineSet(item, { text: "" }) : [{ op: "untext", id: item.id }]),
    },
    zoom: {
        set: (item, values) => timed(item, values, (rest) => ({ op: "setZoom", id: item.id, ...rest })),
        remove: ({ id }) => [{ op: "unzoom", id }],
    },
    layer: {
        set: (item, values) => timed(item, values, (rest) => ({ op: "layer", id: item.id, ...rest })),
        remove: ({ id }) => [{ op: "layerRemove", id }],
    },
    shape: {
        set: (item, values) => timed(item, values, (rest) => ({ op: "setShape", id: item.id, ...rest })),
        remove: ({ id }) => [{ op: "unshape", id }],
    },
    redaction: {
        set: (item, values) => timed(item, values, (rest) => ({ op: "setRedaction", id: item.id, ...rest })),
        remove: ({ id }) => [{ op: "unredact", id }],
    },
    voiceover: {
        set: (item, values) => timed(item, values, (rest) => ({ op: "voiceover", id: item.id, ...rest })),
        remove: ({ id }) => [{ op: "unvoiceover", id }],
    },
    music: {
        set: (item, values) => timed(item, values, (rest) => ({ op: "music", ...rest })),
        remove: () => [{ op: "music", enabled: false }],
    },
    mute: {
        set: () => {
            throw new Error("A muted part has no values. Take it out and mute another one.");
        },
        remove: ({ id }) => {
            const at = id.indexOf("/");
            return [{ op: "audioUnmute", id: id.slice(0, at), part: id.slice(at + 1) }];
        },
    },
    piece: {
        set: (item, { factor, ...ends }) => [
            ...(Object.keys(ends).length > 0 ? [opOf({ op: "trim", clip: item.id, ...ends })] : []),
            ...(factor === undefined ? [] : [opOf({ op: "clipSpeed", clip: item.id, factor })]),
        ],
        remove: ({ id }) => [{ op: "deleteClip", clip: id }],
    },
    transition: {
        set: (item, values) => [opOf({ op: "transition", clip: item.id.slice("join-".length), ...values })],
        remove: ({ id }) => [opOf({ op: "transition", clip: id.slice("join-".length), kind: "none" })],
    },
};

export const setOps = (item: EditItem, values: Values, edit: EditProject): EditOp[] =>
    KINDS[item.kind].set(item, values, edit);
export const removeItemOps = (item: EditItem): EditOp[] => KINDS[item.kind].remove(item);

/** Only layers have an order of their own in the editor. */
export function orderOps(item: EditItem, to: LayerTo): EditOp[] {
    if (item.kind !== "layer") {
        throw new Error(`A ${item.kind} has no order of its own; only layers lie over each other in a chosen order`);
    }

    return [{ op: "layerMove", id: item.id, to }];
}
