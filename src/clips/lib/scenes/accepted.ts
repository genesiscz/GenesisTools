import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { CLIP_FORMAT } from "../clip-format";
import { place, type Size } from "../crop";
import type { Box } from "../facts";
import type { CameraKeys, LayoutSpan } from "../layout";
import type { Proposal } from "../proposals";
import { type PlacedPart, partsOf } from "./arrange";
import { LAYER_NAMES, type LayoutId, layoutsFor, needsOf, PARTS, type Part, SHOWS_PEOPLE } from "./layouts";

/**
 * The layout that stands in the clip, read back from what was accepted. The rules that lay out a clip get better with
 * every version, and a clip that somebody has accepted must not be planned anew by them: its edit still shows the old
 * form, and a zoom or a text would be placed on a picture that nobody sees.
 */

type LayerOp = Extract<EditOp, { op: "layerAdd" }>;

/** The two pictures, and the frame format of the finished one. */
interface Picture {
    source: Size;
    canvas: Size;
    format: string;
}
/** Two stretches that differ by less than this are the same one, seen by two scans. */
const SAME_SEC = 0.05;
/** The parts overlap by a hair and are rounded, so this much between two boxes is nothing. */
const SAME_PLACE = 0.004;

const sorted = (parts: readonly PlacedPart[]) =>
    parts.map(({ part, role }) => `${part} ${role ?? ""}`).sort((a, b) => a.localeCompare(b));

const isSameBox = (a: Box, b: Box) =>
    Math.max(
        Math.abs(a.x - b.x),
        Math.abs(a.y - b.y),
        Math.abs(a.x + a.width - b.x - b.width),
        Math.abs(a.y + a.height - b.y - b.height)
    ) <= SAME_PLACE;

function isSameForm(a: LayoutSpan, b: LayoutSpan): boolean {
    const [first, second] = [partsOf(a), partsOf(b)];

    if (first.length === 0 && second.length === 0) {
        return a.kind === b.kind;
    }

    return (
        sorted(first).join() === sorted(second).join() &&
        first.every((part) =>
            second.some(
                (other) =>
                    other.part === part.part &&
                    other.role === part.role &&
                    isSameBox(other.source, part.source) &&
                    isSameBox(other.canvas, part.canvas)
            )
        )
    );
}

const partNamed = (name: string | undefined): Part | undefined => PARTS.find((part) => LAYER_NAMES[part] === name);

/** One layer of the movie as a part of the picture. Its height follows from the shape of what it shows. */
function placedBy(op: LayerOp, main: Part, source: Size, canvas: Size): PlacedPart | null {
    const role = op.name === LAYER_NAMES.backdrop ? "backdrop" : op.name === LAYER_NAMES.cover ? "cover" : undefined;
    const part = role ? main : partNamed(op.name);
    const { crop, x = 0.5, y = 0.5, width = 1 } = op;

    if (!part || !crop) {
        return null;
    }

    const aspect = (crop.width * source.width) / (crop.height * source.height);
    const height = (width * canvas.width) / aspect / canvas.height;
    return {
        part,
        source: crop,
        canvas: { x: place(x - width / 2), y: place(y - height / 2), width: place(width), height: place(height) },
        shape: op.shape === "circle" ? "circle" : op.corner ? "rounded" : "rect",
        ...(role ? { role } : {}),
    };
}

/** The layers of one stretch as a layout. Two that touch are the camera and the game, whatever they were called. */
function formOf(
    ops: readonly LayerOp[],
    {
        fromSec,
        toSec,
        planned,
        source,
        canvas,
        format,
    }: Picture & { fromSec: number; toSec: number; planned?: LayoutId }
): LayoutSpan | null {
    const main = ops.flatMap(({ name }) => partNamed(name) ?? [])[0] ?? "camera";
    const read = ops.flatMap((op) => placedBy(op, main, source, canvas) ?? []);
    // Before each person had a part of his own, two people were two cameras.
    const areTwo = read.length === 2 && read.every(({ part }) => part === "camera" || part === "camera-2");
    const parts = areTwo
        ? read.map(
              (item): PlacedPart => ({ ...item, part: item.part === "camera" ? "camera-person" : "camera-person-2" })
          )
        : read;
    const solid = parts.filter(({ role }) => !role);
    const named = (part: Part) => solid.find((item) => item.part === part && item.canvas.width > 0.99);
    const [camera, game] = [named("camera"), named("game")];

    if (solid.length === 0) {
        return null;
    }

    const isUpright = format === CLIP_FORMAT;

    if (isUpright && camera && parts.length === 1 && camera.canvas.height > 0.99) {
        return {
            kind: "stack",
            fromSec,
            toSec,
            webcam: camera.source,
            game: camera.source,
            seam: 1,
            layout: "camera-full",
        };
    }

    const isStacked = camera && game && Math.abs(camera.canvas.height + game.canvas.height - 1) < 0.01;

    if (isUpright && isStacked && parts.length === 2) {
        const isSwapped = game.canvas.y < camera.canvas.y;
        return {
            kind: "stack",
            fromSec,
            toSec,
            webcam: camera.source,
            game: game.source,
            seam: camera.canvas.height,
            layout: isSwapped ? "camera-below" : "split",
            ...(isSwapped ? { swapped: true } : {}),
        };
    }

    const shown = new Set(solid.map(({ part }) => part));
    const isWhole = (part: Part) => solid.some((item) => item.part === part && item.canvas.width > 0.99);
    const fits = layoutsFor(format).filter(
        (row) =>
            row.bands.every((band) => band.parts.every((part) => isWhole(part) === (band.parts.length === 1))) &&
            needsOf(row).every((part) => shown.has(part) || row.turns?.includes(part)) &&
            solid.every(({ part }) => needsOf(row).includes(part) || row.cards.some((card) => card.part === part)) &&
            Boolean(row.backdrop) === parts.some(({ role }) => role === "backdrop")
    );
    const row = fits.find(({ id }) => id === planned) ?? fits[0];
    return row ? { kind: "parts", fromSec, toSec, layout: row.id, parts } : null;
}

/** The way of the camera that went with the head. */
function pathIn(ops: readonly EditOp[]): CameraKeys | undefined {
    const frame = ops.find((op) => op.op === "frame");
    return frame?.op === "frame" ? frame.layout?.focusTrack : undefined;
}

const isLayer = (op: EditOp): op is LayerOp => op.op === "layerAdd" && op.source === "movie";

/** What one accepted layout drew, stretch by stretch. A layout that moves its parts is read by its own effect. */
function formsOf({ effect, ops, atSec, toSec }: Proposal, planned: readonly LayoutSpan[], size: Picture): LayoutSpan[] {
    const layers = ops.filter(isLayer).filter((op) => Object.values(LAYER_NAMES).includes(op.name ?? ""));

    if (layers.some((op) => op.track)) {
        return [];
    }

    const forms = [...Map.groupBy(layers, (op) => `${op.startUs ?? 0} ${op.endUs ?? 0}`).values()].flatMap((own) => {
        const times = { fromSec: (own[0].startUs ?? 0) / 1e6, toSec: own[0].endUs ? own[0].endUs / 1e6 : toSec };
        const middle = (times.fromSec + times.toSec) / 2;
        const now = planned.find((span) => middle >= span.fromSec && middle < span.toSec);
        const form = formOf(own, { ...times, planned: now?.layout, ...size });
        // The people of a game's pause belong to the layout with the game, and nobody shall offer them a second time.
        const isPause = form?.kind === "parts" && SHOWS_PEOPLE.has(form.layout) && effect === "face-over-game";
        return form ? [isPause ? { ...form, paused: true as const } : form] : [];
    });
    const frame = ops.find((op) => op.op === "frame");
    const track = pathIn(ops);

    if (!track) {
        // The whole picture on a background has no layer and no camera.
        return frame?.op === "frame" && frame.fit === "contain" ? [{ kind: "source", fromSec: atSec, toSec }] : forms;
    }

    // Where no part stands, the camera went with the head.
    const closer = frame?.op === "frame" ? (frame.layout?.scale ?? 1) : 1;
    const view =
        closer === 1
            ? {}
            : {
                  view: {
                      closer,
                      aside: 0,
                      follow: track.length === 1 ? ("still" as const) : ("always" as const),
                      y: track[0].y,
                  },
              };
    const head: LayoutSpan = { kind: "head", fromSec: atSec, toSec, ...view };
    return forms
        .reduce<LayoutSpan[]>((spans, form) => spans.flatMap((span) => without(span, form)), [head])
        .concat(forms);
}

/** What is left of a stretch beside another one. */
function without(span: LayoutSpan, { fromSec, toSec }: { fromSec: number; toSec: number }): LayoutSpan[] {
    return [
        { ...span, toSec: Math.min(span.toSec, fromSec) },
        { ...span, fromSec: Math.max(span.fromSec, toSec) },
    ].filter((part) => part.toSec - part.fromSec > SAME_SEC);
}

/** The planned layout, with the form that each accepted stretch has in the edit. */
export function asAccepted({
    planned,
    accepted,
    ...picture
}: Picture & {
    planned: readonly LayoutSpan[];
    /** The accepted layouts that nobody chooses anew now. */
    accepted: readonly Proposal[];
}): LayoutSpan[] {
    const forms = accepted.flatMap((proposal) => formsOf(proposal, planned, picture));
    const isPlanned = (form: LayoutSpan) =>
        planned.every(
            (span) =>
                Math.min(span.toSec, form.toSec) - Math.max(span.fromSec, form.fromSec) <= SAME_SEC ||
                isSameForm(span, form)
        );
    const others = forms.filter((form) => !isPlanned(form));
    const path = accepted.map(({ ops }) => pathIn(ops)).find((keys) => keys !== undefined);
    return others
        .reduce<LayoutSpan[]>((spans, form) => spans.flatMap((span) => without(span, form)), [...planned])
        .concat(others)
        .map((span) => (span.kind === "head" && path ? { ...span, path } : span))
        .sort((a, b) => a.fromSec - b.fromSec);
}
