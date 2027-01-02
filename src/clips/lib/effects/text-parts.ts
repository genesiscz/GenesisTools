import { LOOKS } from "@genesiscz/utils/recording-editor/looks";
import { cutLongWords } from "../caption-text";
import { type Refused, refuse } from "../clip-effect";
import type { Scene } from "../conditions";
import { clamp } from "../layout";
import { READ_CHARS_PER_SEC } from "../modes";
import { defineParams, type ParamValues, type PlaceValue, type SpanValue } from "../params";
import {
    downThenUp,
    type Place,
    type Span,
    type Taken,
    type TextOp,
    textBox,
    textRoom,
    type ZoomOp,
} from "../place-text";
import { SAFE_CENTRE_X, SAFE_WRAP } from "../safe-zone";
import { captionsTaken } from "./acting-captions";
import { sec } from "./make";
import { reactionZooms } from "./punch-in";

/** The looks of the library that make sense for one text. "Karaoke" colours words as they are said. */
const LOOK_OPTIONS = LOOKS.filter((row) => !row.look.said).map(({ id, title }) => ({ id, title }));

/** The controls of a text that an effect writes into the picture, the same words for all of them. */
export const [WORDS] = defineParams([
    { id: "text", label: "The words", kind: "text", maxChars: 160, default: null, main: true },
]);
export const TEXT_LOOK = defineParams([
    {
        id: "size",
        label: "Size",
        kind: "number",
        min: 0.03,
        max: 0.15,
        step: 0.002,
        unit: "percent",
        default: null,
        main: true,
        part: "size",
    },
    { id: "place", label: "Place", kind: "place", default: null, main: true },
    { id: "look", label: "How it looks", kind: "choice", options: LOOK_OPTIONS, default: "plate" },
    { id: "color", label: "Colour of the letters", kind: "color", default: null },
]);
export const [WHEN] = defineParams([
    { id: "when", label: "When it shows", kind: "span", minSec: 0.4, maxSec: 20, default: null },
]);
export const [SIZE, PLACE, LOOK, COLOR] = TEXT_LOOK;
/** The same four for an effect with controls of its own that matter more: only two or three show first. */
export const TEXT_LOOK_LATER = defineParams([{ ...SIZE, main: undefined }, { ...PLACE, main: undefined }, LOOK, COLOR]);
/** Everything that a single text can be asked. */
export const TEXT = defineParams([WORDS, ...TEXT_LOOK, WHEN]);

/** On the free background a text is as large as it can be: it fills this much of the width there. */
const FILLED = 0.98;
const SIZE_STEP = 0.005;
/** The most of the picture that one text may take, and the smallest letters that a phone can show. */
const MOST = { width: 0.96, height: 0.8 };
const LEAST_SIZE = 0.022;
/** Where a face that fills the picture leaves the most room. */
const BELOW_CHIN: Place = { x: SAFE_CENTRE_X, y: 0.84 };

export interface TextLook {
    size: number | null;
    place: PlaceValue | null;
    look: string;
    color: string | null;
}

/** Long enough to be read, but not longer than the clip. */
export function readable(during: Span, text: string, { facts }: Scene, leastSec = 1): Span {
    const needs = Math.max(leastSec, text.length / READ_CHARS_PER_SEC);
    return {
        fromSec: during.fromSec,
        toSec: Math.min(facts.durationSec, Math.max(during.toSec, during.fromSec + needs)),
    };
}

interface TextWish {
    scene: Scene;
    own: TextLook;
    text: string;
    during: Span;
    /** The best size first; a smaller one is better than no text. */
    sizes: readonly [number, ...number[]];
    /** The largest size on the free background above or below the picture, where a text covers nothing. */
    outside?: number;
    /** Where it stands when nothing is in the way. */
    wanted: Place;
    /** Places to try instead of everything below and above `wanted`. */
    places?: readonly Place[];
    /** The width at which it wraps, a share of the picture. */
    wrap?: number;
    align?: "left" | "center";
    animate?: TextOp["animate"];
    /** Other texts of the same effect. */
    taken?: readonly Taken[];
    zooms?: readonly ZoomOp[];
    /** Room above the face, in heights of the face; 0 for a small text that may touch a cap. */
    headTop?: number;
    /** "avoid": it never covers the face of somebody else either, as a message of a viewer must not. */
    others?: "avoid" | "prefer";
    /** A person wrote or sized it, so it stands there even when it covers something. */
    insists?: boolean;
}

/**
 * One text in the picture: where a person put it, else at the first place where it covers no face and no caption.
 * `values` are what the effect decided for the controls.
 */
export function writeText(wish: TextWish): { op: TextOp; values: ParamValues } | Refused {
    const { scene, own, during, wanted, sizes } = wish;
    const { facts, context } = scene;
    const view = {
        facts,
        context,
        zooms: wish.zooms ?? reactionZooms(facts, context),
        taken: [...captionsTaken(facts, context), ...(wish.taken ?? [])],
        others: wish.others,
    };
    const room = textRoom({ ...view, headTop: wish.headTop });
    const opOf = (size: number, width = wish.wrap ?? SAFE_WRAP): TextOp => ({
        op: "text",
        from: sec(during.fromSec),
        to: sec(Math.max(during.toSec, during.fromSec + 0.1)),
        text: cutLongWords(wish.text),
        size: sec(size),
        look: own.look,
        ...(own.color ? { color: own.color } : {}),
        animate: wish.animate ?? { kind: "fade", ms: 120 },
        block: { width: sec(width), align: wish.align ?? "center" },
    });
    const found = (wanted: TextOp, place: Place) => {
        const op = keptInside(wanted, place, scene);
        return { op, values: { size: op.size ?? sizes[0], place: { x: op.x ?? place.x, y: op.y ?? place.y } } };
    };
    const tries = own.size === null ? sizes : [own.size];

    if (own.place) {
        const op = opOf(tries[0]);
        return found(op, room.put(op, own.place));
    }

    const zone = room.zone(wanted.y < 0.5 ? "above" : "below", during);

    for (
        let size = own.size === null && zone ? (wish.outside ?? 0) : 0;
        zone && size >= (sizes.at(-1) ?? 0);
        size -= SIZE_STEP
    ) {
        const op = opOf(size, zone.width * FILLED);
        const place = room.open(op, wanted, during);

        if (place) {
            return found(op, place);
        }
    }

    const isWanted = own.size !== null || wish.insists;

    // A text that somebody wants may cover a cap or a forehead before it is left out.
    for (const free of isWanted ? [room, textRoom({ ...view, headTop: 0 })] : [room]) {
        for (const size of tries) {
            const op = opOf(size);
            const place = free.place(op, wish.places ?? downThenUp(wanted), during);

            if (place) {
                return found(op, place);
            }
        }
    }

    if (!isWanted) {
        return refuse("no text has room there without covering the face");
    }

    const op = opOf(tries.at(-1) ?? tries[0]);
    // It covers him now, and two texts over each other are the one thing that nobody can read.
    const place = room.offTexts(op, [BELOW_CHIN, ...downThenUp(wanted)], during) ?? BELOW_CHIN;
    return found(op, room.put(op, place));
}

/** The text at the largest size up to its own at which it lies inside the picture: a person may write a lot. */
export function keptInside(op: TextOp, place: Place, { context }: Scene): TextOp {
    let size = op.size ?? 0.055;
    let box = textBox({ ...op, size }, place, context.canvas);

    while ((box.width > MOST.width || box.height > MOST.height) && size > LEAST_SIZE) {
        size *= 0.94;
        box = textBox({ ...op, size }, place, context.canvas);
    }

    return {
        ...op,
        size: sec(Math.max(size, LEAST_SIZE)),
        x: sec(clamp(place.x, 0.01 + box.width / 2, 0.99 - box.width / 2)),
        y: sec(clamp(place.y, 0.02 + box.height / 2, 0.96 - box.height / 2)),
    };
}

/** When a person said when it shows, then; else when the effect found it. */
export const spanOf = (when: SpanValue | null, found: Span): Span => when ?? found;

interface SeriesWish extends Omit<TextWish, "text" | "during"> {
    texts: ReadonlyArray<{ text: string; during: Span }>;
    /** The text that needs the most room, when it stands for all of them. Absent: each one is asked. */
    probe?: { text: string; during: Span };
}

/** Texts that follow each other in one place and one size: a counter that jumps around cannot be read. */
export function writeSeries({ texts, probe, ...wish }: SeriesWish): { ops: TextOp[]; values: ParamValues } | Refused {
    const { scene, own, sizes, wanted } = wish;
    const [first] = texts;

    if (!first) {
        return refuse("there is nothing to count");
    }

    const asked = probe ? [probe] : texts;
    const widest = asked.reduce((a, b) => (b.text.length > a.text.length ? b : a));
    // The widest text finds the place; where another one does not fit at its own time, the next place is tried.
    const room = textRoom({
        facts: scene.facts,
        context: scene.context,
        zooms: wish.zooms ?? reactionZooms(scene.facts, scene.context),
        taken: captionsTaken(scene.facts, scene.context),
        headTop: wish.headTop,
        others: wish.others,
    });
    const all = (made: { op: TextOp; values: ParamValues }) => ({
        ops: texts.map(
            ({ text, during }): TextOp => ({
                ...made.op,
                text,
                from: sec(during.fromSec),
                to: sec(Math.max(during.toSec, during.fromSec + 0.1)),
            })
        ),
        values: made.values,
    });
    const places = wish.places ?? downThenUp(wanted);

    if (!own.place) {
        for (const size of own.size === null ? sizes : [own.size]) {
            const shape = { size, look: own.look, block: { width: wish.wrap ?? SAFE_WRAP } };

            for (const zone of room.zones) {
                const place = places.find((at) =>
                    asked.every(({ text, during }) => room.free({ ...shape, text }, at, during, zone))
                );

                if (place) {
                    const found = writeText({ ...wish, ...widest, own: { ...own, size, place } });
                    return "refused" in found ? found : all(found);
                }
            }
        }
    }

    // It may cover a face in a part of its time, and only a person may want that.
    if (!own.place && own.size === null && !wish.insists) {
        return refuse("no place in the picture stays free for all of that time");
    }

    const made = writeText({ ...wish, ...widest, sizes });
    return "refused" in made ? made : all(made);
}
