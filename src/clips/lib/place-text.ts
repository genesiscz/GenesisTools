import { SafeJSON } from "@genesiscz/utils/json";
import { focusAt } from "@genesiscz/utils/recording-editor/focus-track";
import { libraryLook } from "@genesiscz/utils/recording-editor/looks";
import type { EditOp, EditProject } from "@genesiscz/utils/recording-editor/project";
import { cardBox } from "@genesiscz/utils/recording-editor/text-layout";
import { type TextLook, textLookSchema } from "@genesiscz/utils/recording-editor/text-look";
import { layoutText } from "@genesiscz/utils/recording-editor/text-metrics";
import { burnedCaptions } from "./burned-captions";
import { planCamera } from "./camera-path";
import type { Box, FactOf, FactsFile } from "./facts";
import { factsOf } from "./facts";
import { boardsIn } from "./game-view";
import {
    cameraIn,
    clamp,
    headNear,
    headWindow,
    type LayoutSpan,
    layoutAt,
    middleOf,
    onCanvas,
    partsOf,
} from "./layout";
import { litCells } from "./light";
import type { ClipContext, ProposalsFile } from "./proposals";
import { LAST_ZONE, LOW_ZONE, SAFE_CENTRE_X, SAFE_ZONE } from "./safe-zone";
import { placedOn } from "./scenes/arrange";
import { isPerson, type Part } from "./scenes/layouts";

export type TextOp = Extract<EditOp, { op: "text" }>;
export type ZoomOp = Extract<EditOp, { op: "zoom" }>;

export interface Span {
    fromSec: number;
    toSec: number;
}

/** A part of the finished picture that is taken for a time. */
export interface Taken extends Span {
    box: Box;
}

export interface Place {
    x: number;
    y: number;
}

/** What decides how large a text is drawn. */
export type TextShape = Pick<TextOp, "text" | "size" | "style" | "block" | "look" | "accent" | "voice">;

/** The looks that a list of operations defines itself, by their ids. The others are in the library. */
export type Looks = ReadonlyMap<string, TextLook>;
const NO_LOOKS: Looks = new Map();
export const looksOf = (ops: readonly EditOp[]): Looks =>
    new Map(ops.flatMap((op) => (op.op === "look" ? [[op.id, textLookSchema.parse(op.look)] as const] : [])));

const PORTRAIT = { width: 1080, height: 1920 };
/** A search for a free place goes this far up and down; `fits` then holds the safe zone. */
const EDGE = { top: 0.05, bottom: 0.9 };
const STEP = 0.02;
/** Room around a head, as a share of its height. Between two sampled frames the head moves on. */
const HEAD_MARGIN = 0.14;
const HEAD_MARGIN_MIN = 0.012;
/** The scan boxes the face from the brows to the chin. Hair or a cap stands above it, about this much of its height. */
const HEAD_TOP = 0.6;
const HEAD_NEAR_SEC = 0.25;
const LINE_NEAR_SEC = 1;
/** A text that `put` moved to the edge of a zone lies in it, although its place is rounded. */
const ROUNDING = 0.001;
/** Without a reading of his face for this long he looks down or hides behind a hand, and he is still there. */
const BLIND_SEC = 0.7;
/** Where he can be before and after a hole in the readings. */
const BLIND_REACH_SEC = 5;
/** A camera over more of the picture than this leaves no place beside it. */
const MOST_BLIND = 0.6;

/** The part of the picture that a text covers, with the editor's own measures (Captions.swift, TextCardLayout.swift). */
export function textBox(shape: TextShape, place: Place, canvas = PORTRAIT, looks = NO_LOOKS): Box {
    const look = shape.look ? (looks.get(shape.look) ?? libraryLook(shape.look)) : undefined;

    if (look) {
        const { left, top, right, bottom } = cardBox({ size: 0.055, ...shape, ...place, look }, canvas);
        return {
            x: left / canvas.width,
            y: top / canvas.height,
            width: (right - left) / canvas.width,
            height: (bottom - top) / canvas.height,
        };
    }

    const px = (shape.size ?? 0.055) * Math.min(canvas.width, canvas.height);
    const { width, height } = layoutText({
        text: shape.text,
        px,
        wrapPx: canvas.width * clamp(shape.block?.width ?? 0.8, 0.15, 0.95),
    });
    const plate = shape.style === "plain" ? { x: 0, y: 0 } : { x: 1.4 * px, y: 0.76 * px };
    const box = { width: (width + plate.x) / canvas.width, height: (height + plate.y) / canvas.height };
    return { ...box, x: place.x - box.width / 2, y: place.y - box.height / 2 };
}

export function overlap(a: Box, b: Box): boolean {
    return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** The place that is wanted, then lower, then the other side of whatever is in the way. */
export function downThenUp(wanted: Place): Place[] {
    const up = steps(wanted.y, EDGE.top).slice(1);
    return [
        ...downFrom(wanted),
        ...up.flatMap((y) => [
            { x: wanted.x, y },
            { x: SAFE_CENTRE_X, y },
        ]),
    ];
}

export function downFrom({ x, y }: Place): Place[] {
    // A wide text fits only when it stands in the middle of the safe zone, left of the middle of the picture.
    const at = x === SAFE_CENTRE_X ? [x] : [x, SAFE_CENTRE_X];
    return steps(y, EDGE.bottom).flatMap((height) => at.map((across) => ({ x: across, y: height })));
}

function steps(from: number, to: number): number[] {
    const count = Math.floor(Math.abs(to - from) / STEP) + 1;
    return Array.from({ length: count }, (_, index) => round(from + Math.sign(to - from) * index * STEP));
}

const round = (value: number) => Math.round(value * 1000) / 1000;

/** What stands under a zoom of the canvas, where the zoom shows it. */
function zoomed(box: Box, zoom: ZoomOp): Box {
    const scale = zoom.scale ?? 1.5;
    const shown = 1 / scale;
    const left = clamp((zoom.focus?.x ?? 0.5) - shown / 2, 0, 1 - shown);
    const top = clamp((zoom.focus?.y ?? 0.5) - shown / 2, 0, 1 - shown);
    return {
        x: (box.x - left) * scale,
        y: (box.y - top) * scale,
        width: box.width * scale,
        height: box.height * scale,
    };
}

function grown(box: Box, headTop: number): Box {
    const room = Math.max(HEAD_MARGIN_MIN, box.height * HEAD_MARGIN);
    const top = Math.max(room, box.height * headTop);
    return { x: box.x - room, y: box.y - top, width: box.width + 2 * room, height: box.height + top + room };
}

/** A box of the source where the game stands in the finished picture; none when the layout cuts it away. */
function inGame(box: Box, span: LayoutSpan): Box[] {
    const game = partsOf(span).filter(({ part }) => !part.startsWith("camera"));
    const at = placedOn(game, box);
    return at ? [at] : [];
}

/** What a place looks like behind a text: how bright it is, its brightest and darkest part, and how busy it is. */
export interface Backdrop {
    bright: number;
    brightest: number;
    darkest: number;
    rough: number;
}

/** The camera as a card on the game, or a part of the screen shown large: a text over its edge looks like a mistake. */
const cardsOf = (span: LayoutSpan | undefined): Box[] =>
    partsOf(span).flatMap(({ canvas }) => (canvas.width < 0.95 ? [canvas] : []));

/** Between a text on the soft background and the picture, and the parts of the screen where every app has its own bars. */
const OPEN_ROOM = 0.012;
const OPEN = { top: 0.055, bottom: 0.835 };

/**
 * What a layout leaves free above and below its picture, where only a soft copy lies. Words stand best there: they
 * cover nothing and are read first. The buttons of the apps stand beside the lower one.
 */
export function openZones(span: LayoutSpan | undefined): { above: Box; below: Box } | null {
    const parts = partsOf(span);
    const solid = parts.filter(({ role }) => !role);

    if (solid.length === 0 || !parts.some(({ role }) => role === "backdrop")) {
        return null;
    }

    const from = Math.min(...solid.map(({ canvas }) => canvas.y)) - OPEN_ROOM;
    const to = Math.max(...solid.map(({ canvas }) => canvas.y + canvas.height)) + OPEN_ROOM;
    return {
        above: { x: SAFE_ZONE.x, y: OPEN.top, width: 1 - 2 * SAFE_ZONE.x, height: Math.max(0, from - OPEN.top) },
        below: { x: SAFE_ZONE.x, y: to, width: SAFE_ZONE.width, height: Math.max(0, OPEN.bottom - to) },
    };
}

const isHim = (part: Part) => part === "camera" || isPerson(part);

const camerasOf = (span: LayoutSpan): Box[] =>
    partsOf(span).flatMap(({ part, canvas }) =>
        isHim(part) && canvas.width * canvas.height < MOST_BLIND ? [canvas] : []
    );

export interface TextRoom {
    /**
     * The free background above or below the picture, 0..1 of the canvas: how much room words have there. Undefined when
     * the layout has none, or changes in this time.
     */
    zone(side: "above" | "below", during: Span): Box | undefined;
    /**
     * The middle of the free background above or below the picture, whichever is on the side of `wanted`; undefined
     * when the layout has none, when the text does not fit there, or when something stands there already.
     */
    open(shape: TextShape, wanted: Place, during: Span): Place | undefined;
    /** Whether a text at this place covers no head, no caption of the source and nothing in `taken`. */
    free(shape: TextShape, place: Place, during: Span, zone?: Box): boolean;
    /** The free parts of the picture, the strictest first. */
    zones: readonly Box[];
    /** The same for a part of the picture that is no text, such as a card. */
    placeBox(boxes: readonly Box[], during: Span): Box | undefined;
    /**
     * The place that a person chose. Nothing moves it away from a face, but the whole text stays where no app lays its
     * buttons.
     */
    put(shape: TextShape, place: Place): Place;
    /**
     * The first free place, or undefined: then the text is left out. `strict`: also when every place covers a face of
     * the game or a board that it opened.
     */
    place(shape: TextShape, places: readonly Place[], during: Span, strict?: boolean): Place | undefined;
    /** The first place that keeps off every other text, whatever else it covers. */
    offTexts(shape: TextShape, places: readonly Place[], during: Span): Place | undefined;
    /**
     * Where the person's head is in the finished picture at each reading, without room around it. `across` is where it
     * stands in the source: it tells two people apart also where one is shown above the other.
     */
    heads: ReadonlyArray<{ atSec: number; box: Box; across: number }>;
    /** Undefined when the light of the clip was never measured. */
    behind(box: Box, during: Span): Backdrop | undefined;
}

/**
 * Where a text may stand. Every effect that draws text asks here, so that no text covers a face: in the layout that is
 * active then, along the path of the head camera, and with each zoom that can be on at that time.
 */
export function textRoom({
    facts,
    context,
    zooms = [],
    taken = [],
    headTop = HEAD_TOP,
    others = "prefer",
    looks = NO_LOOKS,
}: {
    facts: FactsFile;
    context: ClipContext;
    zooms?: readonly ZoomOp[];
    /** Read at each question, so a caller can add what it has just placed. */
    taken?: readonly Taken[];
    /** How much above the face is kept free, in heights of the face. 0 for small texts that may touch a cap. */
    headTop?: number;
    /**
     * Faces outside the webcam. "prefer": a text stays off them where it can, because spoken words must not be lost for
     * a face of the game. "avoid": a text that nobody needs, such as a chat message, is left out before it covers one.
     */
    others?: "prefer" | "avoid";
    /** Looks that the library does not have. */
    looks?: Looks;
}): TextRoom {
    const { source, canvas, layout } = context;
    const shown = (canvas.width / canvas.height) * (source.height / source.width);
    const camera = shown < 1 ? planCamera({ facts, shown, spans: layout })?.keys : undefined;
    const lines = burnedCaptions(facts);

    const inPicture = (box: Box, atSec: number): Box[] => {
        const span = layoutAt(layout, atSec);

        if (span?.kind !== "head" || !camera) {
            // A face outside the webcam is a face of the game: it does not count as the person.
            const parts = partsOf(span);
            const outside = parts.length > 0 && !parts.some(({ part, source }) => isHim(part) && overlap(box, source));
            return outside ? [] : [onCanvas({ box, span, source, canvas })];
        }

        const view = headWindow({ source, canvas, view: span.view });
        const left = clamp((focusAt(camera, atSec * 1e6)?.x ?? 0.5) - view.width / 2, 0, 1 - view.width);
        return [
            {
                x: (box.x - left) / view.width,
                y: (box.y - view.top) / view.height,
                width: box.width / view.width,
                height: box.height / view.height,
            },
        ];
    };
    const strangers = factsOf(facts, "other-face").map(({ box, atSec }) => {
        const span = layoutAt(layout, atSec);
        const boxes = span && partsOf(span).length > 0 ? inGame(box, span) : inPicture(box, atSec);
        return { atSec, boxes: boxes.map((item) => grown(item, 0)) };
    });
    // A board that the game opened is read by everybody, so words keep off it as they do off a face.
    const boards = layout.flatMap((span) => {
        const window = cameraIn(span);
        return partsOf(span).length === 0
            ? []
            : boardsIn(facts, span, window ? [window] : []).map(({ box, fromSec, toSec }) => ({
                  fromSec,
                  toSec,
                  boxes: inGame(box, span),
              }));
    });
    const boardsNow = ({ fromSec, toSec }: Span): Box[] =>
        boards.filter((board) => board.fromSec < toSec && fromSec < board.toSec).flatMap(({ boxes }) => boxes);
    const strangeIn = ({ fromSec, toSec }: Span): Box[] =>
        [
            ...strangers.filter((face) => face.atSec >= fromSec - HEAD_NEAR_SEC && face.atSec <= toSec + HEAD_NEAR_SEC),
            ...boards.filter((board) => board.fromSec < toSec && fromSec < board.toSec),
        ].flatMap(({ boxes }) => boxes);
    const heads = factsOf(facts, "head").map((head) => {
        const plain = inPicture(head.box, head.atSec);
        const close = zooms
            .filter((zoom) => head.atSec >= Number(zoom.from) - 0.1 && head.atSec <= Number(zoom.to) + 0.1)
            .flatMap((zoom) => plain.map((box) => zoomed(box, zoom)));
        return { atSec: head.atSec, boxes: [...plain, ...close].map((box) => grown(box, headTop)) };
    });
    // A caption of the source is read wherever a part shows it, in the game as well as in the webcam. The rule that
    // leaves out a face of the game is for faces.
    const captionAt = (box: Box, atSec: number): Box[] => {
        const parts = partsOf(layoutAt(layout, atSec));
        return parts.length === 0
            ? inPicture(box, atSec)
            : parts.flatMap((part) =>
                  !part.role && overlap(box, part.source) ? (placedOn([part], box, part.part) ?? []) : []
              );
    };
    const burned = lines.map((line) => ({ atSec: line.atSec, boxes: captionAt(line.box, line.atSec) }));

    /** The camera, or the places before and after, for the seconds in which his face was not found. */
    const hidden = ({ fromSec, toSec }: Span): Box[] => {
        const steps = Array.from({ length: Math.ceil((toSec - fromSec) / BLIND_SEC) + 1 }, (_, index) =>
            Math.min(toSec, fromSec + index * BLIND_SEC)
        );
        const blind = steps.filter((atSec) => !heads.some((head) => Math.abs(head.atSec - atSec) <= BLIND_SEC));
        return blind.flatMap((atSec) => {
            const span = layoutAt(layout, atSec);
            const cameras = span ? camerasOf(span) : [];
            const before = heads.findLast((head) => head.atSec <= atSec && head.atSec >= atSec - BLIND_REACH_SEC);
            const after = heads.find((head) => head.atSec > atSec && head.atSec <= atSec + BLIND_REACH_SEC);
            return cameras.length > 0 ? cameras : [...(before?.boxes ?? []), ...(after?.boxes ?? [])];
        });
    };

    /** What stands there whatever a caller places. A search asks the same times again and again. */
    const fixed = new Map<string, Box[]>();
    const fixedAt = ({ fromSec, toSec }: Span): Box[] => {
        const during = heads.filter(
            (head) => head.atSec >= fromSec - HEAD_NEAR_SEC && head.atSec <= toSec + HEAD_NEAR_SEC
        );
        const nearest = during.length > 0 ? undefined : headNear(facts, middleOfSpan(fromSec, toSec), 2);
        return (
            [
                ...(nearest ? heads.filter((head) => head.atSec === nearest.atSec) : during),
                ...burned.filter(
                    (line) => line.atSec >= fromSec - LINE_NEAR_SEC && line.atSec <= toSec + LINE_NEAR_SEC
                ),
            ]
                .flatMap((item) => item.boxes)
                .concat(
                    layout
                        .filter((span) => span.fromSec < toSec && fromSec < span.toSec)
                        .flatMap((span) => cardsOf(span))
                )
                // His own place counts for every caller; only the faces of others may be covered when nothing else is free.
                .concat(hidden({ fromSec, toSec }))
                .concat(others === "avoid" ? strangeIn({ fromSec, toSec }) : [])
        );
    };
    const textsIn = (during: Span): Box[] =>
        [...taken, ...(context.standing ?? [])]
            .filter((item) => item.fromSec < during.toSec && during.fromSec < item.toSec)
            .map(({ box }) => box);
    const blocked = (during: Span): Box[] => {
        const key = `${during.fromSec} ${during.toSec}`;
        const known = fixed.get(key) ?? fixedAt(during);
        fixed.set(key, known);
        const texts = textsIn(during);
        return texts.length === 0 ? known : [...known, ...texts];
    };
    // A text is as large at one place as at another, and it is measured letter by letter.
    const atOrigin = new Map<string, Box>();
    const boxOf = (shape: TextShape, { x, y }: Place): Box => {
        const { text, size, style, look, block, accent, voice } = shape;
        const key = SafeJSON.stringify([text, size, style, look, block, accent, voice], { strict: true });
        const box = atOrigin.get(key) ?? textBox(shape, { x: 0, y: 0 }, canvas, looks);
        atOrigin.set(key, box);
        return { ...box, x: box.x + x, y: box.y + y };
    };
    const wanted = context.safeZone ?? SAFE_ZONE;
    const clear = (box: Box, boxes: readonly Box[], zone = wanted) =>
        box.y >= zone.y - ROUNDING &&
        box.y + box.height <= zone.y + zone.height + ROUNDING &&
        box.x >= zone.x - ROUNDING &&
        box.x + box.width <= zone.x + zone.width + ROUNDING &&
        !boxes.some((other) => overlap(box, other));
    const fits = (shape: TextShape, place: Place, boxes: readonly Box[], zone = wanted) =>
        clear(boxOf(shape, place), boxes, zone);
    const zones = wanted === SAFE_ZONE ? [SAFE_ZONE, LOW_ZONE, LAST_ZONE] : [wanted];

    const widest = zones.at(-1) ?? wanted;
    const zone = (side: "above" | "below", during: Span): Box | undefined => {
        const now = layout.filter((span) => span.fromSec < during.toSec && during.fromSec < span.toSec);
        const free = now.length === 1 ? openZones(now[0]) : null;
        return free?.[side];
    };
    const open = (shape: TextShape, near: Place, during: Span): Place | undefined => {
        const free = zone(near.y < 0.5 ? "above" : "below", during);
        const y = free ? round(free.y + free.height / 2) : 0;
        const places = free ? [0.5, SAFE_CENTRE_X].map((x) => ({ x, y })) : [];
        return places.find((place) => fits(shape, place, blocked(during), free));
    };

    const lightOf = (fact: FactOf<"light">) => {
        const span = layoutAt(layout, fact.atSec);
        const parts = partsOf(span);
        const boxes = (box: Box) =>
            parts.length > 0
                ? parts.flatMap((part) =>
                      overlap(box, part.source) ? (placedOn([{ ...part, role: undefined }], box, part.part) ?? []) : []
                  )
                : inPicture(box, fact.atSec);
        return {
            atSec: fact.atSec,
            cells: litCells(fact).flatMap((cell) => boxes(cell.box).map((box) => ({ ...cell, box }))),
        };
    };
    // Only the captions ask for it.
    let light: Array<ReturnType<typeof lightOf>> | undefined;

    return {
        heads: factsOf(facts, "head").flatMap(({ box, atSec }) =>
            inPicture(box, atSec).map((shown) => ({ atSec, box: shown, across: middleOf(box).x }))
        ),
        behind(box, { fromSec, toSec }) {
            light ??= factsOf(facts, "light").map(lightOf);
            const cells = light
                .filter((reading) => reading.atSec >= fromSec - 1 && reading.atSec <= toSec)
                .flatMap((reading) => reading.cells.filter((cell) => overlap(cell.box, box)));
            const mean = (of: (cell: (typeof cells)[number]) => number) =>
                cells.reduce((sum, cell) => sum + of(cell), 0) / cells.length;
            const edges = cells.flatMap((cell) => [cell.bright - cell.rough, cell.bright + cell.rough]);
            return cells.length === 0
                ? undefined
                : {
                      bright: mean((cell) => cell.bright),
                      brightest: Math.min(255, Math.max(...edges)),
                      darkest: Math.max(0, Math.min(...edges)),
                      rough: mean((cell) => cell.rough),
                  };
        },
        zones,
        zone,
        open,
        put(shape, place) {
            // A box with an accent above it is not even around the place, so the text moves by what its box has to.
            const box = textBox(shape, place, canvas, looks);
            const held = insideZone(box, widest);
            return {
                x: round(place.x + held.x - (box.x + box.width / 2)),
                y: round(place.y + held.y - (box.y + box.height / 2)),
            };
        },
        offTexts: (shape, places, during) => places.find((place) => fits(shape, place, textsIn(during), widest)),
        free: (shape, place, during, zone) => fits(shape, place, [...blocked(during), ...boardsNow(during)], zone),
        placeBox(boxes, during) {
            const taken = blocked(during);
            return zones.flatMap((zone) => boxes.find((box) => clear(box, taken, zone)) ?? [])[0];
        },
        place(shape, places, during, strict = false) {
            const outside = places[0] && open(shape, places[0], during);

            if (outside) {
                return outside;
            }

            const boxes = blocked(during);
            const strange = others === "prefer" ? strangeIn(during) : [];
            const off = [...boxes, ...strange, ...(strict ? boardsNow(during) : [])];
            const tries = strange.length > 0 && !strict ? [off, boxes] : [off];

            for (const taken of tries) {
                for (const zone of zones) {
                    const found = places.find((place) => fits(shape, place, taken, zone));

                    if (found) {
                        return found;
                    }
                }
            }

            return undefined;
        },
    };
}

/** The middle of a box that is moved into the zone as far as it has to be; a box that is too large stands in its middle. */
export function insideZone(box: Box, zone: Box): Place {
    const along = (from: number, size: number, start: number, room: number) =>
        size >= room ? start + room / 2 : clamp(from, start, start + room - size) + size / 2;
    return {
        x: round(along(box.x, box.width, zone.x, zone.width)),
        y: round(along(box.y, box.height, zone.y, zone.height)),
    };
}

const middleOfSpan = (fromSec: number, toSec: number) => (fromSec + toSec) / 2;

/**
 * The texts that a person wrote in the editor: no effect made them, and what is placed now keeps off them. Nobody can
 * tell while an accepted effect does not say which texts are its own.
 */
export function writtenByHand(
    edit: EditProject,
    { proposals, made = {} }: Pick<ProposalsFile, "proposals" | "made">,
    canvas = PORTRAIT
): Taken[] {
    const accepted = proposals.filter(({ state, ops }) => state === "accepted" && ops.length > 0);

    if (accepted.some(({ id }) => !made[id])) {
        return [];
    }

    const claimed = new Set(accepted.flatMap(({ id }) => made[id].map((item) => item.id)));
    const looks: Looks = new Map(Object.entries(edit.looks ?? {}));
    return (edit.texts ?? [])
        .filter(({ id }) => !claimed.has(id))
        .map((note) => ({
            fromSec: note.startUs / 1e6,
            toSec: note.endUs / 1e6,
            box: textBox(note, { x: note.x, y: note.y }, canvas, looks),
        }));
}

/** The text operations of a proposal as taken parts of the picture. A text that moves takes all of its way. */
export function takenBy(ops: readonly EditOp[], canvas = PORTRAIT): Taken[] {
    const looks = looksOf(ops);
    return ops.flatMap((op): Taken[] => {
        if (op.op !== "text") {
            return [];
        }

        const [fromSec, toSec] = [Number(op.from), Number(op.to)];
        const { track } = op;

        if (!track) {
            return [{ fromSec, toSec, box: textBox(op, { x: op.x ?? 0.5, y: op.y ?? 0.12 }, canvas, looks) }];
        }

        return track.map((key, index) => {
            const next = track[index + 1] ?? key;
            const [a, b] = [key, next].map((place) => textBox(op, place, canvas, looks));
            return {
                fromSec: index === 0 ? fromSec : key.at,
                toSec: index + 1 < track.length ? next.at : toSec,
                box: around(a, b),
            };
        });
    });
}

function around(a: Box, b: Box): Box {
    const [x, y] = [Math.min(a.x, b.x), Math.min(a.y, b.y)];
    return {
        x,
        y,
        width: Math.max(a.x + a.width, b.x + b.width) - x,
        height: Math.max(a.y + a.height, b.y + b.height) - y,
    };
}

export const zoomsOf = (ops: readonly EditOp[]): ZoomOp[] => ops.flatMap((op) => (op.op === "zoom" ? [op] : []));
