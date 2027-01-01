import { z } from "zod";
import { textSizeMax } from "./behind";
import {
    KEY_REACH_US,
    KEY_WORDS,
    type KeyEase,
    type KeyValues,
    type KeyWord,
    keyEaseSchema,
    keyLookFields,
    keysAround,
    keyValuesAt,
    type TimedKey,
} from "./keys";
import { type MediaLayer, mediaLayerSchema } from "./layers";
import { sourceTimeSchema, timeToUs } from "./plan";
import type { EditOp, EditProject, EditTextNote, EditZoom } from "./project";

const share = z.number().min(0).max(1);

/**
 * One key of a text, a layer or a zoom, at a second of the source. Each number has the word of the thing's own operation
 * (a layer has a width, a text a size, a zoom a scale), and what is left out is what the thing has at that second.
 */
export const keyOps = [
    z
        .object({
            op: z.literal("key"),
            id: z.string(),
            at: sourceTimeSchema,
            x: share.optional(),
            y: share.optional(),
            width: z.number().min(0.05).max(1).optional(),
            size: z.number().min(0.02).max(0.4).optional(),
            scale: z.number().min(1).max(4).optional(),
            opacity: keyLookFields.opacity,
            turn: keyLookFields.turn,
            /** How it comes to this key from the one before: "smooth" (absent), "linear" or "cut". */
            ease: keyEaseSchema.optional(),
        })
        .strict(),
    /** Takes the key at a second away; without `at` all of them, and the thing stays as it is at its first key. */
    z.object({ op: z.literal("unkey"), id: z.string(), at: sourceTimeSchema.optional() }).strict(),
    /** Puts a key at another second of the thing's own time. */
    z.object({ op: z.literal("moveKey"), id: z.string(), at: sourceTimeSchema, to: sourceTimeSchema }).strict(),
] as const;

type Op<T extends EditOp["op"]> = Extract<EditOp, { op: T }>;
type AnyKey = TimedKey & KeyValues & Pick<NonNullable<MediaLayer["track"]>[number], "crop">;

/** A thing that can have keys, whatever kind it is. */
interface Keyed {
    kind: "text" | "layer" | "zoom";
    startUs: number;
    endUs: number;
    /** What it has without keys; its words are the ones that a key of it can say. */
    own: KeyValues;
    keys: readonly AnyKey[];
    /** `crop`: the part of its source that a layer shows from now on. */
    save(keys: readonly AnyKey[], own: KeyValues, crop?: AnyKey["crop"]): EditProject;
}

/** The numbers that every key of the kind says. The others stand in all keys or in none. */
const PLACE: Record<Keyed["kind"], readonly KeyWord[]> = {
    text: ["x", "y"],
    layer: ["x", "y", "width"],
    zoom: ["x", "y", "scale"],
};

/** Not turned and fully seen is what everything is, so an edit does not say it. */
function said<T extends { opacity?: number; turn?: number }>(item: T): T {
    const { opacity, turn, ...rest } = item;
    return { ...rest, ...(opacity === 1 ? {} : { opacity }), ...(turn === 0 ? {} : { turn }) } as T;
}

function ofText(project: EditProject, note: EditTextNote): Keyed {
    const { track: _track, ...still } = note;
    return {
        kind: "text",
        startUs: note.startUs,
        endUs: note.endUs,
        own: { x: note.x, y: note.y, size: note.size, opacity: note.opacity ?? 1, turn: note.turn ?? 0 },
        keys: note.track ?? [],
        save: (keys, own) => {
            const most = textSizeMax(note);
            const track = keys.map((key) =>
                key.size === undefined ? key : { ...key, size: Math.min(most, key.size) }
            );
            const next = said({ ...still, ...own, ...(track.length > 0 ? { track } : {}) }) as EditTextNote;
            return { ...project, texts: project.texts?.map((item) => (item.id === note.id ? next : item)) };
        },
    };
}

function ofLayer(project: EditProject, layer: MediaLayer): Keyed {
    if (layer.source === "movie" && layer.behind === "person") {
        throw new Error(`layer ${layer.id} is the whole picture cut out, so it has no place that keys could move`);
    }

    const { track: _track, turn, ...still } = layer;
    return {
        kind: "layer",
        startUs: layer.startUs,
        endUs: layer.endUs,
        own: { x: layer.x, y: layer.y, width: layer.width, opacity: layer.opacity, turn: turn ?? 0 },
        keys: layer.track ?? [],
        save: (keys, own, crop = still.crop) => {
            const next = mediaLayerSchema.parse({
                ...still,
                ...own,
                crop,
                turn: own.turn === 0 ? undefined : own.turn,
                ...(keys.length > 0 ? { track: keys } : {}),
            });
            const media = project.layers?.media.map((item) => (item.id === layer.id ? next : item)) ?? [];
            return { ...project, layers: { order: project.layers?.order ?? [], media } };
        },
    };
}

function ofZoom(project: EditProject, zoom: EditZoom): Keyed {
    const { track: _track, origin: _origin, ...still } = zoom;
    return {
        kind: "zoom",
        startUs: zoom.startUs,
        endUs: zoom.endUs,
        own: { x: zoom.focusX, y: zoom.focusY, scale: zoom.scale },
        keys: zoom.track ?? [],
        save: (keys, { x = zoom.focusX, y = zoom.focusY, scale = zoom.scale }) => {
            const track = keys.flatMap(({ x: at, y: down, scale: near, ...key }) =>
                at === undefined || down === undefined || near === undefined
                    ? []
                    : [{ ...key, x: at, y: down, scale: near }]
            );
            const next = { ...still, scale, focusX: x, focusY: y, ...(track.length > 0 ? { track } : {}) };
            return { ...project, zooms: project.zooms.map((item) => (item.id === zoom.id ? next : item)) };
        },
    };
}

function keyedThing(project: EditProject, id: string): Keyed {
    const note = project.texts?.find((item) => item.id === id);

    if (note) {
        return ofText(project, note);
    }

    const layer = project.layers?.media.find((item) => item.id === id);

    if (layer) {
        return ofLayer(project, layer);
    }

    const zoom = project.zooms.find((item) => item.id === id);

    if (zoom) {
        return ofZoom(project, zoom);
    }

    const ids = [project.texts, project.layers?.media, project.zooms].flatMap((list) =>
        (list ?? []).map((item) => item.id)
    );
    throw new Error(`no text, layer or zoom ${id} that can have keys; ids: ${ids.join(", ") || "none"}`);
}

const seconds = (us: number) => Math.round(us / 1000) / 1000;
const near = (a: number, b: number) => Math.abs(a - b) < KEY_REACH_US;

/** A second inside the thing's own time. */
function inside({ startUs, endUs, kind }: Keyed, id: string, us: number): number {
    if (us < startUs - KEY_REACH_US || us > endUs + KEY_REACH_US) {
        throw new RangeError(
            `${kind} ${id} is there from ${seconds(startUs)} to ${seconds(endUs)} s, so it has no key at ${seconds(us)} s`
        );
    }

    return Math.min(endUs, Math.max(startUs, us));
}

function keyAt(thing: Keyed, id: string, us: number): AnyKey {
    const key = thing.keys.find((item) => near(item.atUs, us));

    if (!key) {
        const times = thing.keys.map((item) => seconds(item.atUs)).join(", ");
        throw new Error(`${thing.kind} ${id} has no key at ${seconds(us)} s; its keys: ${times || "none"}`);
    }

    return key;
}

/** The part of a layer's source at a time, where its keys say one. */
function cropAt(keys: readonly AnyKey[], us: number): AnyKey["crop"] {
    const around = keysAround(keys, us);
    const [from, to] = [around?.from.crop, around?.to.crop];

    if (!around || !from || !to) {
        return from;
    }

    // Eased as every other number of the key (MotionKeys.swift draws it the same way).
    const between = (word: keyof typeof from) => from[word] + (to[word] - from[word]) * around.share;
    return { x: between("x"), y: between("y"), width: between("width"), height: between("height") };
}

/** The op `key`: a new key, or other numbers for the one that is there. */
export function setKey(project: EditProject, op: Op<"key">): EditProject {
    const { op: _op, id, at, ease, ...asked } = op;
    const thing = keyedThing(project, id);
    const words = Object.keys(thing.own);
    const foreign = Object.keys(asked).filter((word) => !words.includes(word));

    if (foreign.length > 0) {
        throw new Error(`a key of a ${thing.kind} takes ${words.join(", ")} and ease, not ${foreign.join(", ")}`);
    }

    const atUs = inside(thing, id, timeToUs(at));
    const old = thing.keys.find((key) => near(key.atUs, atUs));
    const now = keyValuesAt(thing.keys, thing.own, old?.atUs ?? atUs);
    // A number that one key says stands in all of them, so a later look at one key never depends on another.
    const spoken = KEY_WORDS.filter(
        (word) =>
            PLACE[thing.kind].includes(word) ||
            asked[word] !== undefined ||
            thing.keys.some((key) => key[word] !== undefined)
    );
    const full = (values: KeyValues): KeyValues =>
        Object.fromEntries(spoken.map((word) => [word, values[word] ?? thing.own[word]]));
    const reached: KeyEase = ease ?? old?.ease ?? "smooth";
    const crop = old?.crop ?? cropAt(thing.keys, atUs);
    const key = { atUs: old?.atUs ?? atUs, ...full({ ...now, ...asked }), ease: reached, ...(crop ? { crop } : {}) };
    const others = thing.keys.filter((item) => item !== old).map((item) => ({ ...item, ...full(item) }));
    return thing.save(
        [...others, key].sort((a, b) => a.atUs - b.atUs),
        thing.own
    );
}

/** The op `unkey`. With its last key gone the thing stays as that key had it. */
export function removeKey(project: EditProject, op: Op<"unkey">): EditProject {
    const thing = keyedThing(project, op.id);
    const gone = op.at === undefined ? thing.keys[0] : keyAt(thing, op.id, timeToUs(op.at));

    if (!gone) {
        throw new Error(`${thing.kind} ${op.id} has no keys`);
    }

    const left = op.at === undefined ? [] : thing.keys.filter((key) => key !== gone);
    return left.length > 0
        ? thing.save(left, thing.own)
        : thing.save([], keyValuesAt([gone], thing.own, gone.atUs), gone.crop);
}

/** The op `moveKey`: held inside the thing's time, and never onto another key. */
export function moveKey(project: EditProject, op: Op<"moveKey">): EditProject {
    const thing = keyedThing(project, op.id);
    const key = keyAt(thing, op.id, timeToUs(op.at));
    const atUs = inside(thing, op.id, timeToUs(op.to));
    const others = thing.keys.filter((item) => item !== key);

    if (others.some((item) => near(item.atUs, atUs))) {
        throw new Error(`${thing.kind} ${op.id} has a key at ${seconds(atUs)} s already`);
    }

    return thing.save(
        [...others, { ...key, atUs }].sort((a, b) => a.atUs - b.atUs),
        thing.own
    );
}
