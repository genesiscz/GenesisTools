import { z } from "zod";
import { type Box, boxSchema } from "../facts";
import type { EffectParam } from "../params";
import { UPRIGHT_LAYOUTS } from "./upright-layouts";
import { WIDE_LAYOUTS } from "./wide-layouts";

/** What a layout can show of the streamer's picture. A person can move the box of each one. */
export const PARTS = [
    "camera",
    "game",
    "camera-2",
    "game-2",
    "detail",
    "picture",
    "camera-person",
    "camera-person-2",
] as const;
export type Part = (typeof PARTS)[number];

/** The part shows one of two people, who can sit in one camera. */
export const isPerson = (part: Part): boolean => part.startsWith("camera-person");

export const PART_TITLES: Readonly<Record<Part, string>> = {
    camera: "Camera",
    game: "Game",
    "camera-2": "Second camera",
    "game-2": "Second game",
    detail: "Detail",
    picture: "Whole picture",
    "camera-person": "One person",
    "camera-person-2": "The other person",
};

/** How the layers of a layout are named in the editor. Nothing else may use these names: a layout is known by them. */
export const LAYER_NAMES: Readonly<Record<Part | "backdrop" | "cover", string>> = {
    camera: "Face",
    game: "Game",
    "camera-2": "Second face",
    "game-2": "Second game",
    detail: "Detail",
    picture: "Picture",
    "camera-person": "Person",
    "camera-person-2": "Other person",
    backdrop: "Backdrop",
    cover: "Cover",
};

/** Where each part stands in the source, 0..1; null: it is not there. A part that is missing was not looked for. */
export const partBoxesSchema = z.partialRecord(z.enum(PARTS), boxSchema.nullable());
export type PartBoxes = z.infer<typeof partBoxesSchema>;

export const LAYOUT_IDS = [
    "split",
    "camera-below",
    "half",
    "camera-full",
    "camera-wide",
    "game-full",
    "whole",
    "small-camera",
    "round-camera",
    "watching",
    "two-cameras",
    "two-people",
    "speaker",
    "two-games",
    "detail",
    "as-streamed",
    "game-corner",
    "face-beside",
    "face-fills",
    "two-halves",
    "two-windows",
] as const;
export type LayoutId = (typeof LAYOUT_IDS)[number];

/** A row over the whole width. Several parts of one row stand side by side. */
export interface LayoutBand {
    parts: readonly Part[];
    /**
     * A share of the height. "camera": the picture itself decides, between a third and a half. "whole": as tall as the
     * part is when all of it shows. "rest": what the others leave.
     */
    height: number | "camera" | "whole" | "rest";
    /**
     * The share of the width of each part. "face": as much as his head needs. "rest": what the others leave. Absent: the
     * same for all.
     */
    widths?: ReadonlyArray<number | "face" | "rest">;
    /** "stream": from the left to the right as the parts stand in the stream, so that he looks into the picture. */
    order?: "stream";
}

/** A part that lies over the rows. */
export interface LayoutCard {
    part: Part;
    shape: "rounded" | "circle";
    /** Shares of the finished picture: its width, and the place of its middle. */
    width: number;
    /** "corner": the free corner on his own side of the stream. */
    place: { x: number; y: number } | "corner";
    /** How wide its picture may be for its height. Absent: 1.6. */
    most?: number;
    /** The layout is whole without it. */
    optional?: true;
}

export interface LayoutRow {
    id: LayoutId;
    /** The frame formats that it is made for (formats/index.ts of the recording editor). */
    formats: readonly string[];
    /** By the format: the layout that says the same there. */
    elsewhere?: Readonly<Record<string, LayoutId>>;
    title: string;
    /** One line for a person. */
    about: string;
    /** From the top to the bottom. */
    bands: readonly LayoutBand[];
    cards: readonly LayoutCard[];
    /** One of these parts shows at a time, each while he speaks. */
    turns?: readonly [Part, Part];
    /** A soft, large copy of this part fills what the rows leave free. */
    backdrop?: Part;
    /** Where the middle of the rows stands when they leave room, 0..1 from the top. Absent: in the middle. */
    middle?: number;
    /** What a person can change beside the boxes. */
    params: readonly EffectParam[];
    /** Where captions stand best, 0..1 of the height; null: under the line between the two pictures. */
    captionY: number | null;
}

/** One row for each layout, of every format. */
export const LAYOUTS: readonly LayoutRow[] = [...UPRIGHT_LAYOUTS, ...WIDE_LAYOUTS];

/** The layouts that a picture of this format can have. */
export const layoutsFor = (format: string): LayoutRow[] => LAYOUTS.filter(({ formats }) => formats.includes(format));

/** The same wish in the picture of another format, null when that has nothing like it. */
export function layoutIn(format: string, id: LayoutId): LayoutId | null {
    const { formats, elsewhere } = layoutRow(id);
    return formats.includes(format) ? id : (elsewhere?.[format] ?? null);
}

export function layoutRow(id: LayoutId): LayoutRow {
    const row = LAYOUTS.find((item) => item.id === id);

    if (!row) {
        throw new Error(`No layout ${id}`);
    }

    return row;
}

/** The parts that a layout cannot do without. */
export const needsOf = ({ bands, cards, turns }: LayoutRow): Part[] => [
    ...new Set([
        ...bands.flatMap((band) => band.parts),
        ...(turns ?? []),
        ...cards.flatMap((item) => (item.optional ? [] : [item.part])),
    ]),
];

/** It shows two people who can sit in one camera. */
export const isOfTwo = (row: LayoutRow): boolean => needsOf(row).some(isPerson);

const MISSING: Readonly<Record<Part, string>> = {
    camera: "No camera is in the picture here. Draw its box when it is.",
    game: "The camera fills the picture here, so there is no game to show.",
    "camera-2": "It needs a second camera. Draw its box.",
    "game-2": "It needs a second picture of the game. Draw its box.",
    detail: "It needs a part of the screen to show large. Draw its box.",
    picture: "There is no picture.",
    "camera-person": "It needs two people who sit side by side in the camera. Draw a box for each when they are there.",
    "camera-person-2":
        "It needs two people who sit side by side in the camera. Draw a box for each when they are there.",
};

/** The layouts that show people and nothing else: the effect that shows the face alone draws them. */
export const SHOWS_PEOPLE: ReadonlySet<LayoutId> = new Set([
    "camera-wide",
    "two-people",
    "speaker",
    "face-fills",
    "two-halves",
    "two-windows",
]);

/** Why a layout cannot show this scene, in words for a person, or null. */
export function blockedBy(row: LayoutRow, boxes: PartBoxes): string | null {
    const missing = needsOf(row).find((part) => !boxes[part]);
    return missing ? MISSING[missing] : null;
}

/** The box of a camera that fills the picture. */
export const isFull = (box: Box | null | undefined): boolean => Boolean(box && box.width * box.height > 0.9);
