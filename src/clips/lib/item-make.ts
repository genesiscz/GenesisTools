import { type EditOp, type EditProject, editOpSchema } from "@genesiscz/utils/recording-editor/project";
import { type EditItem, type Values, withOwnLook } from "./items";

/**
 * New elements by hand, the values that an element has now, and what "the look" of one means when it is copied to others.
 * The keys are the ones that `setOps` takes, so what is read can be written back.
 */

export const ADDED_KINDS = ["text", "zoom", "redaction", "shape", "layer", "voiceover"] as const;
export type AddedKind = (typeof ADDED_KINDS)[number];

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

    return { ops: [...own.ops, parsed.data], say: `Add ${maker.title}` };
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
                "shape",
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

/**
 * What goes along when a person copies the look of one element to others of its kind: how it is drawn and how it moves,
 * never its words, its place or its time. "none" takes a field away where the first one has none.
 */
const LOOK_OF: Partial<Record<EditItem["kind"], (values: Values) => Values>> = {
    text: ({ look = "none", color = "none", style, animate }) => ({
        look,
        color,
        ...(look === "none" && style !== undefined ? { style } : {}),
        ...(animate === undefined ? {} : { animate }),
    }),
    zoom: ({ scale, easeInMs, easeOutMs }) => ({
        scale,
        ...(easeInMs === undefined ? {} : { easeInMs }),
        ...(easeOutMs === undefined ? {} : { easeOutMs }),
    }),
    redaction: ({ style }) => ({ style }),
    shape: ({ color, width, appear }) => ({ color, width, ...(appear === undefined ? {} : { appear }) }),
};

export function lookValues(edit: EditProject, item: EditItem): Values {
    const of = LOOK_OF[item.kind];

    if (!of) {
        throw new Error(`A ${item.kind} has no look that others could take`);
    }

    return of(valuesOf(edit, item));
}
