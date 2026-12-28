import type { FrameFormat } from "@genesiscz/utils/recording-editor/formats";
import {
    type EditClip,
    type EditMarker,
    type EditProject,
    type EditTextNote,
    frameSchema,
    musicSchema,
    textNoteSchema,
} from "@genesiscz/utils/recording-editor/project";
import type { TextLook } from "@genesiscz/utils/recording-editor/text-look";
import { CUT_LOOK, type JoinTransition, kindOfLook } from "@genesiscz/utils/recording-editor/transition-data";
import type { TransitionLook } from "@genesiscz/utils/recording-editor/transitions";
import { ITEMS } from "./top-items";
import { toUs } from "./top-moves";
import { type BuiltPart, type Entry, NO_NOTE, NOTE_SIZE, noteOf, type Plan, transitionOf } from "./types";

/** What the plan writes into the edit over the whole, element by element. */

/** A part of the joined movie with the words that the clip gives it. */
export interface PlacedPart extends BuiltPart {
    /** The name of the clip, for its chapter mark. */
    title: string;
    /** The filled lines of its note. */
    lines: string[];
}

/** The looks of the library that the plan names, by their ids. */
export interface TopLooks {
    notes: Readonly<Record<string, TextLook>>;
    transitions: Readonly<Record<string, TransitionLook>>;
}

/** A note that shows for less than this is only a flicker. */
const LEAST_NOTE_SEC = 0.4;
const NOTE_WIDTH = 0.8;
const MARKER_LETTERS = 80;

const playsUs = ({ fromUs, toUs: endUs, speed }: EditClip): number => (endUs - fromUs) / speed;

/** The moment of the movie that plays so long after the first of these pieces starts. */
function momentAt(pieces: readonly EditClip[], us: number): number {
    let left = us;

    for (const piece of pieces) {
        const length = playsUs(piece);

        if (left <= length) {
            return Math.round(piece.fromUs + left * piece.speed);
        }

        left -= length;
    }

    return pieces.at(-1)?.toUs ?? 0;
}

/** The centre of the block that holds the lines, so that they start or end where the note is wanted. */
function centreOf({ x, align }: { x: number; align: "left" | "center" | "right" }): number {
    const side = { left: 1, center: 0, right: -1 }[align];
    return Math.min(1, Math.max(0, x + (side * NOTE_WIDTH) / 2));
}

/** The note of a clip on the pieces of it that play. Null: it shows none. */
export function noteText({
    plan,
    format,
    entry,
    lines,
    pieces,
}: {
    plan: Plan;
    format: FrameFormat;
    entry: Entry;
    lines: readonly string[];
    pieces: readonly EditClip[];
}): EditTextNote | null {
    const choice = noteOf(plan, entry);
    const lengthUs = pieces.reduce((sum, piece) => sum + playsUs(piece), 0);
    const [delayUs, holdUs] = [toUs(choice.delaySec), toUs(choice.holdSec)];
    const wanted = choice.at === "start" ? delayUs : lengthUs - delayUs - holdUs;
    const [from, to] = [Math.max(0, wanted), Math.min(lengthUs, wanted + holdUs)];

    if (choice.style === NO_NOTE || lines.length === 0 || to - from < toUs(LEAST_NOTE_SEC)) {
        return null;
    }

    const place = choice.place ?? format.noteAt;
    const startUs = momentAt(pieces, from);
    return textNoteSchema.parse({
        id: ITEMS.note(entry.id).id,
        startUs,
        // A person can play a part of the clip twice, and then its end can lie before its start.
        endUs: Math.max(startUs + toUs(LEAST_NOTE_SEC), momentAt(pieces, to)),
        text: lines.join("\n"),
        x: centreOf(place),
        y: place.y,
        size: choice.size ?? NOTE_SIZE,
        look: choice.style,
        block: { width: NOTE_WIDTH, align: place.align },
    });
}

/** How a clip comes in, or null for a plain cut. */
export function joinOf(plan: Plan, entry: Entry, looks: TopLooks): JoinTransition | null {
    const { look, ms } = transitionOf(plan, entry);

    if (look === CUT_LOOK) {
        return null;
    }

    const own = looks.transitions[look];

    if (!own) {
        throw new Error(`There is no transition "${look}" in the library any more. Choose another one`);
    }

    return { look, kind: kindOfLook(look), ms: ms ?? Math.max(50, own.ms) };
}

export function markerOf(entry: string, title: string, first: EditClip): EditMarker {
    const label = title.replace(/\s+/gu, " ").trim().slice(0, MARKER_LETTERS).trim();
    return { id: ITEMS.marker(entry).id, atUs: first.fromUs, label: label || "Clip" };
}

export const musicOf = ({ music }: Plan) => (music ? musicSchema.parse(music) : undefined);

/** The movie has the shape already. The edit names it, so that the export and the check know which one it is. */
export const frameOf = ({ aspect }: FrameFormat): EditProject["frame"] =>
    frameSchema.parse({
        ...{ aspect, fit: "cover", padding: 0, cornerRadius: 0, shadow: false },
        background: { kind: "none" },
    });
