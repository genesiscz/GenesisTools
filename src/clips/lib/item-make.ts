import { timeToUs } from "@genesiscz/utils/recording-editor/plan";
import { canvasShape, type EditOp, type EditProject, editOpSchema } from "@genesiscz/utils/recording-editor/project";
import { drawnTexts } from "./agent/checks/evidence";
import type { AddedKind } from "./item-kinds";
import { type EditItem, type Values, withOwnLook } from "./items";
import { type Looks, looksOf, overlap, type Span, type TextOp, textBox } from "./place-text";

/**
 * New elements by hand, the values that an element has now, and what "the look" of one means when it is copied to others.
 * The keys are the ones that `setOps` takes, so what is read can be written back.
 */

interface Maker {
    op: EditOp["op"];
    title: string;
    /** How long it stands when nobody says it; null for a sound, which has the length of its file. */
    seconds: number | null;
    values?: Values;
}

const MAKERS: Record<AddedKind, Maker> = {
    text: { op: "text", title: "Text", seconds: 3, values: { text: "Your text", x: 0.5, y: 0.7 } },
    zoom: { op: "zoom", title: "Zoom", seconds: 3, values: { scale: 1.8, focus: { x: 0.5, y: 0.5 } } },
    redaction: {
        op: "redact",
        title: "Blur",
        seconds: 3,
        values: { rect: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 }, style: "blur" },
    },
    shape: { op: "shape", title: "Mark", seconds: 3, values: { kind: "arrow", at: { x: 0.5, y: 0.5 } } },
    layer: { op: "layerAdd", title: "Picture", seconds: 3 },
    voiceover: { op: "voiceover", title: "Sound", seconds: null },
};

/** Layers that show the movie lie over the source picture, so a zoom of that picture would be seen by nobody. */
const isLaidOut = (edit: EditProject) => edit.layers?.media.some(({ source }) => source === "movie") ?? false;

/** How far up and down a text looks for a free height, and how far it goes in one step. */
const HEIGHTS = { top: 0.08, bottom: 0.9, step: 0.02 };
/** Two texts that only just do not touch are read as one. */
const AIR = 0.01;

/**
 * Where a text stands that nobody gave a height: at the usual one, and above it when another text is there in its time.
 * Most captions stand at that height too. When everything above is taken it goes below, and else it stays.
 */
function freeHeight(edit: EditProject, text: TextOp, during: Span, own: Looks): number {
    const shape = canvasShape(edit);
    const canvas = { width: shape.width * 1080, height: shape.height * 1080 };
    const looks: Looks = new Map([...Object.entries(edit.looks ?? {}), ...own]);
    const others = drawnTexts(edit).filter(
        ({ note }) => note.startUs / 1_000_000 < during.toSec && during.fromSec < note.endUs / 1_000_000
    );
    const isFree = (y: number) => {
        const box = textBox(text, { x: text.x ?? 0.5, y }, canvas, looks);
        const room = { ...box, y: box.y - AIR, height: box.height + 2 * AIR };
        return (
            room.y >= HEIGHTS.top &&
            room.y + room.height <= HEIGHTS.bottom &&
            !others.some((other) => overlap(room, other.box))
        );
    };
    const usual = text.y ?? 0.5;
    const steps = Array.from({ length: Math.ceil(1 / HEIGHTS.step) }, (_, index) => index * HEIGHTS.step);
    const heights = [...steps.map((step) => usual - step), ...steps.map((step) => usual + step)];
    return Math.round((heights.find(isFree) ?? usual) * 1000) / 1000;
}

/** An end nearer than this is no element that a person could see or take. */
const SHORTEST_SEC = 0.2;

export function addOps(
    edit: EditProject,
    { kind, atSec, toSec, values }: { kind: AddedKind; atSec: number; toSec?: number; values: Values }
): { ops: EditOp[]; say: string } {
    const maker = MAKERS[kind];
    const end = edit.source.durationUs / 1_000_000;
    const from = Math.max(0, Math.min(atSec, end - SHORTEST_SEC));
    const to = Math.min(end, Math.max(from + SHORTEST_SEC, toSec ?? from + (maker.seconds ?? 0)));
    const own = kind === "text" ? withOwnLook(edit, values) : { ops: [], values };
    const parsed = editOpSchema.safeParse({
        op: maker.op,
        ...maker.values,
        ...(kind === "zoom" && isLaidOut(edit) ? { target: "canvas" } : {}),
        ...(maker.seconds === null ? { at: from } : { from, to }),
        ...own.values,
    });

    if (!parsed.success) {
        const why = parsed.error.issues.map((issue) => `${issue.path.join(".") || "values"}: ${issue.message}`);
        throw new Error(`The editor cannot add this: ${why.join("; ")}`);
    }

    const op = parsed.data;

    if (op.op === "text" && values.y === undefined) {
        // The values can name other times than the ones the text was asked at.
        const during = { fromSec: timeToUs(op.from) / 1_000_000, toSec: timeToUs(op.to) / 1_000_000 };
        op.y = freeHeight(edit, op, during, looksOf(own.ops));
    }

    return { ops: [...own.ops, op], say: `Add ${maker.title}` };
}

const byId = <T extends { id: string }>(rows: readonly T[] | undefined, id: string) =>
    rows?.find((row) => row.id === id);

function picked<T extends object>(row: T | undefined, keys: ReadonlyArray<keyof T & string>): Record<string, unknown> {
    return Object.fromEntries(keys.flatMap((key) => (row?.[key] === undefined ? [] : [[key, row[key]]])));
}

/** What the element has now, under the names that `item.set` takes. A spoken line and a muted part have no values. */
export function valuesOf(edit: EditProject, { id, kind }: Pick<EditItem, "id" | "kind">): Values {
    switch (kind) {
        case "text":
        case "caption":
            return picked(byId(edit.texts, id), [
                "text",
                "x",
                "y",
                "size",
                "style",
                "look",
                "color",
                "accent",
                "voice",
                "animate",
                "block",
                "behind",
                "opacity",
                "turn",
            ]);
        case "zoom": {
            const zoom = byId(edit.zooms, id);
            return zoom
                ? {
                      ...picked(zoom, ["scale", "mode", "easeInMs", "easeOutMs"]),
                      focus: { x: zoom.focusX, y: zoom.focusY },
                  }
                : {};
        }
        case "redaction": {
            const part = byId(edit.redactions, id);
            return part
                ? {
                      ...picked(part, ["style", "label", "follow", "dim", "cutout", "fadeMs", "cell"]),
                      rect: { x: part.x, y: part.y, width: part.width, height: part.height },
                  }
                : {};
        }
        case "shape": {
            const shape = byId(edit.shapes, id);
            return shape
                ? {
                      ...picked(shape, ["kind", "color", "width", "appear"]),
                      start: { x: shape.x1, y: shape.y1 },
                      end: { x: shape.x2, y: shape.y2 },
                  }
                : {};
        }
        case "layer":
            return picked(byId(edit.layers?.media, id), [
                "x",
                "y",
                "width",
                "opacity",
                "turn",
                "shape",
                "corner",
                "soft",
                "shadow",
                "crop",
                "hidden",
                "name",
                "videoSound",
                "loop",
                "behind",
            ]);
        case "voiceover":
            return picked(byId(edit.audio.voiceovers, id), ["volume", "label", "file"]);
        case "piece": {
            const piece = byId(edit.clips, id);
            return piece
                ? { from: piece.fromUs / 1_000_000, to: piece.toUs / 1_000_000, factor: piece.speed ?? 1 }
                : {};
        }
        default:
            return {};
    }
}
