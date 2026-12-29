import { hashOf } from "@genesiscz/utils/ai/media/order";
import type { CanvasBox, FrameFormat } from "@genesiscz/utils/recording-editor/formats";
import { type EditProject, type EditTextNote, editProjectSchema } from "@genesiscz/utils/recording-editor/project";
import { cardBox } from "@genesiscz/utils/recording-editor/text-layout";
import { withoutUnusedLooks } from "@genesiscz/utils/recording-editor/text-look-ops";
import { frameOf } from "./top-write";

/**
 * A clip in another shape than its own. What belongs to its movie comes from the clip's own edit at every build: the cuts,
 * the zooms and marks on the picture, the words, the sound. What stands on the canvas (texts, layers, the frame) belongs to
 * the shape: it is made once, and from the first change of a person on it is his.
 */

/** The clip's own edit, and which of its texts are captions. */
export interface HomeEdit {
    edit: EditProject;
    captions: ReadonlySet<string>;
}

/** `clips/<id>/faces/<format>/`: the edit, and what the last build took over from the clip. */
export interface Face {
    edit: EditProject;
    /** Section -> sha of what was taken over. A section that is not like that any more was changed in this shape. */
    wrote: Readonly<Record<string, string>>;
    /** Which of its texts are the captions that were taken over. */
    captions: readonly string[];
}

export interface DerivedFace extends Face {
    /** The sections that somebody changed in this shape. They do not follow the clip any more. */
    byHand: string[];
}

type Taken = Partial<EditProject>;

/** What stands on the canvas of a shape, without the captions, and the looks that its texts have. */
export interface Laid {
    canvas: Taken;
    looks: EditProject["looks"];
}

const pick = <K extends keyof EditProject>(edit: EditProject, ...keys: K[]): Taken =>
    Object.fromEntries(keys.flatMap((key) => (edit[key] === undefined ? [] : [[key, edit[key]]])));
const onPicture = ({ zooms }: EditProject) => zooms.filter(({ target }) => target !== "canvas");
/** What was put on the picture in this shape: everything but the captions, which come from the clip. */
export const onCanvas = (edit: EditProject, captions: readonly string[]): Taken => ({
    ...pick(edit, "frame", "layers", "tilt", "camera", "matte"),
    zooms: edit.zooms.filter(({ target }) => target === "canvas"),
    texts: (edit.texts ?? []).filter(({ id }) => !captions.includes(id)),
});

const MARKS = { id: "marks", title: "the marks and hidden parts" };
/** What a shape takes from the clip, in the words of a person. The captions are the one more section below. */
const SECTIONS: ReadonlyArray<{ id: string; title: string; read(edit: EditProject): Taken }> = [
    { id: "cuts", title: "the cuts", read: (edit) => pick(edit, "clips", "transitions") },
    { id: "zooms", title: "the zooms", read: (edit) => ({ zooms: onPicture(edit) }) },
    {
        ...MARKS,
        read: (edit) => pick(edit, "shapes", "redactions", "redactionJoins", "lens", "privacy"),
    },
    { id: "sound", title: "the sound", read: (edit) => pick(edit, "audio") },
    { id: "colour", title: "the colour", read: (edit) => pick(edit, "grade") },
];
type HiddenParts = NonNullable<EditProject["redactions"]>;
/** In `wrote`, beside the sections: one hidden part of the clip, as it was taken over. */
const hiddenKey = (id: string) => `hidden:${id}`;

/**
 * The hidden parts of a shape whose marks somebody changed. A name or an address that is hidden in the clip later has to be
 * hidden here too, so each part follows by itself: a new one comes along, and one that nobody touched here is as the clip has
 * it now. Only a part that somebody changed or took out in this shape stays as he left it.
 */
function hiddenHere(
    home: HiddenParts,
    here: HiddenParts,
    before: Readonly<Record<string, string>>
): { list: HiddenParts; wrote: Record<string, string> } {
    const wrote: Record<string, string> = {};
    const own = new Map(here.map((part) => [part.id, part]));

    for (const part of home) {
        const known = before[hiddenKey(part.id)];
        const mine = own.get(part.id);
        const isUntouched = mine ? shaOf(mine) === (known ?? shaOf(part)) : known === undefined;

        if (isUntouched) {
            own.set(part.id, part);
        }

        wrote[hiddenKey(part.id)] = isUntouched ? shaOf(part) : (known ?? shaOf(part));
    }

    // A part that left the clip leaves the shape too, unless he changed or added it here.
    const atHome = new Set(home.map(({ id }) => id));

    for (const [id, mine] of own) {
        if (!atHome.has(id) && shaOf(mine) === before[hiddenKey(id)]) {
            own.delete(id);
        }
    }

    return { list: [...own.values()], wrote };
}

/** The one section that a shape gives back to the clip when somebody changed it there (face-steps.ts). */
export const cutsOf = (edit: EditProject): Taken => pick(edit, "clips", "transitions");
const CAPTIONS = { id: "captions", title: "the captions" };
export const CANVAS = { id: "canvas", title: "what stands on the picture" };

/** A wide picture has less height for the same letters. */
const WIDE_LETTERS = 0.74;
const LEAST_LETTERS = 0.03;
const NEAR_SHAPE = 0.02;
/** As soft as the light around a face in the upright layouts. */
const SOFT = 0.6;
const UNDER = 0.004;

/** The captions of the clip, one under the other's place, at the lower edge of what every player leaves free. */
export function lowCaptions({ edit, captions }: HomeEdit, { full, safe }: FrameFormat): EditTextNote[] {
    const share = full.width > full.height ? WIDE_LETTERS : 1;
    const texts = (edit.texts ?? [])
        .filter(({ id }) => captions.has(id))
        .map(({ track: _track, behind: _behind, ...text }) => ({
            ...text,
            size: Math.max(LEAST_LETTERS, Math.round(text.size * share * 1000) / 1000),
        }));
    const heights = texts.map((text) => {
        const look = text.look ? edit.looks?.[text.look] : undefined;

        if (!look) {
            return (text.size * Math.min(full.width, full.height)) / full.height;
        }

        const box = cardBox({ ...text, look }, full);
        return (box.bottom - box.top) / full.height;
    });
    // One line for all of them, so that a card with two lines does not make the next one jump.
    const y = safe.y + safe.height - Math.max(0, ...heights) / 2;
    return texts.map((text) => ({
        ...text,
        x: safe.x + safe.width / 2,
        y: Math.max(0.5, Math.round(y * 1000) / 1000),
    }));
}

/** The whole picture in the new shape. What it leaves free is filled with a soft copy of it. */
export function wholePicture(edit: EditProject, format: FrameFormat): Taken {
    const { source } = edit;
    const frame = frameOf(format);
    const shape = format.full.width / format.full.height;
    const own = source.width / source.height;

    if (!frame || Math.abs(own / shape - 1) < NEAR_SHAPE) {
        return { frame };
    }

    const isWide = own > shape;
    const free = (1 - (isWide ? shape / own : own / shape)) / 2;
    const bands: CanvasBox[] = isWide
        ? [0, 1 - free - UNDER].map((y) => ({ x: 0, y, width: 1, height: free + UNDER }))
        : [0, 1 - free - UNDER].map((x) => ({ x, y: 0, width: free + UNDER, height: 1 }));
    const media = bands.map((band, index) => {
        // The part of the picture that has the shape of the band, from its middle.
        const aspect = (band.width * format.full.width) / (band.height * format.full.height);
        const [width, height] = aspect > own ? [1, own / aspect] : [aspect / own, 1];
        return {
            ...{ id: `backdrop-${index}`, kind: "video" as const, file: source.video, source: "movie" as const },
            ...{ name: "Backdrop", startUs: 0, endUs: source.durationUs, soft: SOFT },
            ...{ x: band.x + band.width / 2, y: band.y + band.height / 2, width: band.width },
            crop: { x: (1 - width) / 2, y: (1 - height) / 2, width, height },
        };
    });
    return {
        frame: { ...frame, fit: "contain", background: { kind: "color", colors: ["#000000"] } },
        layers: editProjectSchema.shape.layers.parse({ media }),
    };
}

const shaOf = (value: unknown) => hashOf(value);

/** Section -> sha, as `wrote` has them. */
export const sectionMarks = (edit: EditProject, captions: readonly string[]): Record<string, string> => ({
    ...Object.fromEntries(SECTIONS.map(({ id, read }) => [id, shaOf(read(edit))])),
    [CAPTIONS.id]: shaOf((edit.texts ?? []).filter(({ id }) => captions.includes(id))),
    [CANVAS.id]: canvasMark({ edit, captions }),
});

export const cutsMark = (edit: EditProject): string => shaOf(cutsOf(edit));

/** What a build remembers of the canvas, to know later whether somebody changed it. */
export const canvasMark = ({ edit, captions }: Pick<Face, "edit" | "captions">): string =>
    shaOf(onCanvas(edit, captions));

/**
 * The edit of a clip in this shape: from the clip alone the first time, and later from the clip and from what somebody
 * did in this shape. Pure.
 */
export function deriveFace(
    home: HomeEdit,
    face: Face | null,
    format: FrameFormat,
    /** What the director puts on the canvas (direct.ts). Absent: the whole picture of the stream. */
    laid?: Laid
): DerivedFace {
    const isCaption = (list: readonly string[]) => (text: Pick<EditTextNote, "id">) => list.includes(text.id);
    const mine = face?.edit;
    const wrote: Record<string, string> = {};
    const byHand: string[] = [];
    /** What somebody changed in this shape stays. Everything else follows the clip. */
    const taken = <T>({ id, title }: { id: string; title: string }, fromHome: T, here: T | undefined): T => {
        const before = face?.wrote[id];

        if (here !== undefined && before !== undefined && shaOf(here) !== before) {
            byHand.push(title);
            wrote[id] = before;
            return here;
        }

        wrote[id] = shaOf(fromHome);
        return fromHome;
    };
    const sections = SECTIONS.map((section) => taken(section, section.read(home.edit), mine && section.read(mine)));
    const captions = taken(
        CAPTIONS,
        lowCaptions(home, format),
        mine?.texts?.filter(isCaption(face?.captions ?? [])) ?? (mine ? [] : undefined)
    );
    const canvas = taken(
        CANVAS,
        laid ? laid.canvas : { zooms: [], texts: [], ...wholePicture(home.edit, format) },
        mine && onCanvas(mine, face.captions)
    );
    const merged: Taken = Object.assign({}, ...sections);
    const hidden = hiddenHere(home.edit.redactions ?? [], merged.redactions ?? [], face?.wrote ?? {});
    Object.assign(wrote, hidden.wrote);

    if (byHand.includes(MARKS.title)) {
        merged.redactions = hidden.list;
    }

    const edit = editProjectSchema.parse(
        withoutUnusedLooks(
            editProjectSchema.parse({
                source: home.edit.source,
                revision: mine?.revision ?? 0,
                ...pick(
                    home.edit,
                    "transcript",
                    "captions",
                    "captionsLook",
                    "cursor",
                    "clicks",
                    "cursorSmooth",
                    "motion"
                ),
                ...(mine ? pick(mine, "lanes") : {}),
                ...canvas,
                ...merged,
                zooms: [...(merged.zooms ?? []), ...(canvas.zooms ?? [])],
                texts: [...captions, ...(canvas.texts ?? [])],
                looks: { ...home.edit.looks, ...laid?.looks, ...mine?.looks },
            })
        )
    );
    return { edit, wrote, captions: captions.map(({ id }) => id), byHand };
}
