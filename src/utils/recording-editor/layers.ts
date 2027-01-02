import { basename } from "node:path";
import { z } from "zod";
import { LAYER_DEPTHS, namingMatte } from "./behind";
import { CAMERA_SHAPES } from "./camera";
import { recordingItemId } from "./item-ids";
import { keyLookFields, keysWithout, laterKeys, turnSchema } from "./keys";
import type { EditOp, EditProject, OpFacts } from "./project";

/** What an operation can place. */
export const LAYER_FILE_KINDS = ["image", "video"] as const;
export type LayerFileKind = (typeof LAYER_FILE_KINDS)[number];
/** A drawing is written by the tool that measured it and never by an operation: its numbers belong to its readings. */
export const MEDIA_LAYER_KINDS = [...LAYER_FILE_KINDS, "drawing"] as const;
export const CAMERA_LAYER_ID = "camera";

/** A part of a picture, 0..1 from its top left. */
export const layerCropSchema = z
    .object({
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        width: z.number().min(0.01).max(1),
        height: z.number().min(0.01).max(1),
    })
    .refine((box) => box.x + box.width <= 1.001 && box.y + box.height <= 1.001, "the crop leaves the picture");

/** One place of a layer that moves: where it stands, and which part of its source it shows, at `atUs` of the movie. */
export const layerKeySchema = z.object({
    atUs: z.number().int().nonnegative(),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().min(0.05).max(1),
    crop: layerCropSchema.optional(),
    ...keyLookFields,
});
export type LayerKey = z.infer<typeof layerKeySchema>;
export const LAYER_TRACK_MAX = 600;

/**
 * What a layer with source "movie" behind the person does. "cut-out" (absent): the picture loses its colour and the
 * person keeps it, with a line around them. "depth": the camera moves towards the person, who comes nearer than the
 * room behind them.
 */
export const LAYER_LOOKS = ["cut-out", "depth"] as const;

/** Times follow the source through cuts. The centre and width are fractions of the canvas. */
export const mediaLayerSchema = z.object({
    id: z.string().min(1),
    kind: z.enum(MEDIA_LAYER_KINDS),
    file: z.string().min(1),
    startUs: z.number().int().nonnegative(),
    endUs: z.number().int().positive(),
    x: z.number().min(0).max(1).default(0.5),
    y: z.number().min(0).max(1).default(0.5),
    width: z.number().min(0.05).max(1).default(0.35),
    opacity: z.number().min(0).max(1).default(1),
    /** Degrees, clockwise, about its middle. Absent: it stands straight. */
    turn: turnSchema.optional(),
    shape: z.enum(CAMERA_SHAPES).optional(),
    hidden: z.boolean().default(false),
    name: z.string().max(40).optional(),
    videoStartMs: z.number().int().nonnegative().default(0),
    videoSound: z.boolean().default(false),
    loop: z.boolean().default(false),
    /**
     * "movie": the layer shows the edit's own movie at the frame that plays (a face above the game), so nothing is
     * decoded twice and a cut never moves the two apart. `file` then only names the movie. Such a layer is a part of
     * the picture: it is drawn under the captions and texts, and a canvas zoom zooms it. Absent: `file` is the source.
     */
    source: z.enum(["movie"]).optional(),
    /** The part of the source that the layer shows; its height follows from this part's shape. Absent: all of it. */
    crop: layerCropSchema.optional(),
    /**
     * What the layer stands behind (behind.ts). With source "movie" and "person" the layer is the cut-out look: all of
     * the picture loses its colour, and the person keeps it, with a line around them. Its place and width do not apply.
     */
    behind: z.enum(LAYER_DEPTHS).optional(),
    /** Only with source "movie" and behind "person". Under "depth" the place of the layer is the point the move goes to. */
    look: z.enum(LAYER_LOOKS).optional(),
    /**
     * Only with kind "drawing" (drawing.ts). "picture": its outlines are places of the movie's picture and go with every
     * zoom, frame and crop of it. Absent: of the canvas.
     */
    on: z.enum(["picture"]).optional(),
    /**
     * Ids of clips: the layer shows only while one of them plays. A replay plays the same seconds of the source again, so
     * without them the card of a close-up would stand in the normal pass too. A clip that is split keeps its layers
     * (withPieces).
     */
    clips: z.array(z.string().min(1)).min(1).optional(),
    /** Rounds the corners of a layer that keeps its own shape: a share of its shorter side. `shape` makes it a square. */
    corner: z.number().min(0).max(0.5).optional(),
    /** 0..1: how blurred and a little darker it is drawn, for a copy of the picture that only fills the canvas. */
    soft: z.number().min(0).max(1).optional(),
    /** 0..1: how dark the soft shadow under it is. It has the shape of what is seen, also of a cut-out PNG. */
    shadow: z.number().min(0).max(1).optional(),
    /**
     * Its places over time, in time order, each reached as its `ease` says, and the ends hold. It wins over x, y, width
     * and crop, and over opacity and turn where the keys say them. A person who places the layer by hand ends it.
     */
    track: z.array(layerKeySchema).min(1).max(LAYER_TRACK_MAX).optional(),
});
export type MediaLayer = z.infer<typeof mediaLayerSchema>;

export const layerStackSchema = z.object({
    order: z.array(z.string()).default([]),
    media: z.array(mediaLayerSchema).default([]),
});

type LayerRef = { id: string; kind: "camera" | MediaLayer["kind"] };

export function layerOrderOf(project: EditProject): LayerRef[] {
    const remaining = new Map<string, LayerRef>();
    const order = project.layers?.order ?? [];
    const result: LayerRef[] = [];
    if (project.camera) {
        const camera: LayerRef = { id: CAMERA_LAYER_ID, kind: "camera" };
        if (order.includes(CAMERA_LAYER_ID)) {
            remaining.set(camera.id, camera);
        } else {
            result.push(camera);
        }
    }

    for (const { id, kind } of project.layers?.media ?? []) {
        if (id !== CAMERA_LAYER_ID) {
            remaining.set(id, { id, kind });
        }
    }

    for (const id of order) {
        const layer = remaining.get(id);
        if (layer) {
            result.push(layer);
            remaining.delete(id);
        }
    }

    return [...result, ...remaining.values()];
}

/** Where a clip became two, the layers that show only in it show in the new piece too. `from`: new id to old id. */
export function withPieces(project: EditProject, from: ReadonlyMap<string, string>): EditProject {
    const { layers } = project;

    if (!layers?.media.some(({ clips }) => clips) || from.size === 0) {
        return project;
    }

    const media = layers.media.map((layer) => {
        const more = [...from].flatMap(([piece, clip]) => (layer.clips?.includes(clip) ? [piece] : []));
        return layer.clips && more.length > 0 ? { ...layer, clips: [...layer.clips, ...more] } : layer;
    });
    return { ...project, layers: { ...layers, media } };
}

/** Index zero is the bottom. A step past either edge leaves the edit unchanged. */
export function moveLayer(
    project: EditProject,
    id: string,
    to: "top" | "bottom" | "up" | "down" | number
): EditProject {
    const order = layerOrderOf(project).map((layer) => layer.id);
    const index = order.indexOf(id);
    if (index < 0) {
        throw new Error(`no layer ${id}`);
    }

    const last = order.length - 1;
    const targets = { top: last, bottom: 0, up: index + 1, down: index - 1 };
    const target = Math.min(last, Math.max(0, typeof to === "number" ? to : targets[to]));
    if (index === target) {
        return project;
    }

    order.splice(index, 1);
    order.splice(target, 0, id);
    return { ...project, layers: { media: project.layers?.media ?? [], order } };
}

const sortedKeys = (keys: readonly LayerKey[]) => [...keys].sort((a, b) => a.atUs - b.atUs);

/** What becomes of the movement of a layer that gets other values, and no movement with them. */
function keysAfter(layer: MediaLayer, op: Extract<EditOp, { op: "layer" }>): LayerKey[] | undefined {
    if (!layer.track || [op.x, op.y, op.width, op.crop].some((value) => value !== undefined)) {
        return undefined;
    }

    const byUs = (op.startUs ?? layer.startUs) - layer.startUs;
    const keepsLength = byUs !== 0 && (op.endUs ?? layer.endUs) - layer.endUs === byUs;
    // A part of the movie follows something in the picture, and that stays at its second.
    const track = keepsLength && layer.source !== "movie" ? laterKeys(layer.track, byUs) : layer.track;
    const kept = keysWithout(
        track,
        (["opacity", "turn"] as const).filter((word) => op[word] !== undefined)
    );
    // A file takes the place of a part of the movie: what the keys cut out of the movie is not in that file.
    return layer.source === "movie" && op.file !== undefined ? kept.map(({ crop: _crop, ...key }) => key) : kept;
}

function layerEndUs(startUs: number, endUs: number, durationUs: number): number {
    const end = Math.min(endUs, durationUs);
    if (startUs >= end) {
        throw new RangeError("a layer must start before it ends and inside the source movie");
    }

    return end;
}

export function addMediaLayer(
    project: EditProject,
    op: Extract<EditOp, { op: "layerAdd" }>,
    facts: OpFacts
): EditProject {
    if ((op.file === undefined) === (op.source === undefined)) {
        throw new Error('layerAdd needs a file, or source "movie" for a part of the edit\'s own movie, and not both');
    }

    if (op.source === "movie" && op.kind !== "video") {
        throw new Error('a layer with source "movie" is of kind "video"');
    }

    if (op.videoStartMs !== undefined && (op.kind !== "video" || op.source === "movie")) {
        throw new Error("videoStartMs belongs to a layer that plays a video file");
    }

    const startUs = op.startUs ?? facts.playheadUs ?? project.clips[0].fromUs;
    let endUs = op.endUs ?? (op.source === "movie" ? project.source.durationUs : undefined);
    if (endUs === undefined) {
        const duration = op.kind === "image" ? 5_000_000 : facts.videoDurationUs;
        if (duration === undefined) {
            throw new Error("layerAdd needs the video's duration or an explicit endUs");
        }

        endUs = startUs + duration;
    }

    if (op.source === "movie" && op.behind && (op.behind !== "person" || op.crop)) {
        throw new Error(
            'a part of the movie already stands under the texts; behind "person" takes the whole movie, without a crop'
        );
    }

    if (op.look && (op.source !== "movie" || op.behind !== "person")) {
        throw new Error('look belongs to a layer with source "movie" and behind "person"');
    }

    // A second video often fills the picture. Over the texts it would hide the captions, so a new one stands under them.
    const behind = op.behind ?? (op.kind === "video" && op.source === undefined ? "texts" : undefined);
    const layer = mediaLayerSchema.parse({
        ...op,
        ...(behind ? { behind } : {}),
        ...(op.track ? { track: sortedKeys(op.track) } : {}),
        file: op.file ?? basename(project.source.video),
        id: recordingItemId("l"),
        startUs,
        endUs: layerEndUs(startUs, endUs, project.source.durationUs),
    });
    const layers = {
        order: [...layerOrderOf(project).map((item) => item.id), layer.id],
        media: [...(project.layers?.media ?? []), layer],
    };
    return namingMatte({ ...project, layers }, behind);
}

export function editMediaLayer(
    project: EditProject,
    op: Extract<EditOp, { op: "layer" | "layerRemove" }>
): EditProject {
    const stack = project.layers;
    const layer = stack?.media.find((item) => item.id === op.id);
    if (!stack || !layer) {
        throw new Error(`no layer ${op.id}`);
    }

    if (op.op === "layerRemove") {
        const media = stack.media.filter((item) => item.id !== layer.id);
        return { ...project, layers: { media, order: stack.order.filter((id) => id !== layer.id) } };
    }

    if (
        (op.kind ?? layer.kind) !== "video" &&
        (op.videoStartMs !== undefined || op.videoSound !== undefined || op.loop !== undefined)
    ) {
        throw new Error("videoStartMs, videoSound and loop require a video layer");
    }

    // Replace File on a part of the movie makes it an ordinary layer, and the old crop belongs to the old picture.
    const {
        shape: oldShape,
        source: oldSource,
        crop: oldCrop,
        behind: oldBehind,
        look: oldLook,
        turn: oldTurn,
        track: _track,
        ...old
    } = layer;
    const source = op.file === undefined ? oldSource : undefined;
    if (source === "movie") {
        if (op.videoStartMs !== undefined || op.videoSound !== undefined || op.loop !== undefined) {
            throw new Error("a part of the movie plays with it: videoStartMs, videoSound and loop do not apply");
        }

        if (op.kind === "image") {
            throw new Error('a layer with source "movie" is of kind "video"; give a file to replace it with a picture');
        }
    }

    const { op: _op, shape, crop, behind, track, turn = oldTurn, ...change } = op;
    const nextTrack = track === undefined ? keysAfter(layer, op) : (track ?? undefined);
    const nextCrop = crop === undefined && source === oldSource ? oldCrop : crop;
    const nextBehind = behind === undefined ? oldBehind : behind === "none" ? undefined : behind;

    if (source === "movie" && nextBehind && (nextBehind !== "person" || nextCrop)) {
        throw new Error(
            'a part of the movie already stands under the texts; behind "person" takes the whole movie, without a crop'
        );
    }

    const nextShape = shape === undefined ? oldShape : shape;
    const endUs = layerEndUs(change.startUs ?? layer.startUs, change.endUs ?? layer.endUs, project.source.durationUs);
    // Replace File with a picture: the old video's start, sound and loop no longer mean anything.
    const videoOnly =
        change.kind === "image" && layer.kind === "video" ? { videoStartMs: 0, videoSound: false, loop: false } : {};
    const updated = mediaLayerSchema.parse({
        ...old,
        ...videoOnly,
        ...change,
        endUs,
        ...(nextShape ? { shape: nextShape } : {}),
        ...(turn ? { turn } : {}),
        ...(source ? { source } : {}),
        ...(nextCrop ? { crop: nextCrop } : {}),
        ...(nextBehind ? { behind: nextBehind } : {}),
        ...(oldLook && source === "movie" && nextBehind === "person" ? { look: oldLook } : {}),
        ...(nextTrack ? { track: sortedKeys(nextTrack) } : {}),
    });
    const media = stack.media.map((item) => (item.id === op.id ? updated : item));
    return namingMatte({ ...project, layers: { ...stack, media } }, nextBehind);
}

/** Keep a stale order readable for check() until a writer next saves. Implicit order stays implicit. */
export function layersForSave(project: EditProject): EditProject {
    const stack = project.layers;
    if (!stack) {
        return project;
    }

    const present = new Set(layerOrderOf(project).map((layer) => layer.id));
    const order = stack.order.filter((id) => present.delete(id));
    const duration = project.source.durationUs;
    const media = stack.media.map((layer) => {
        if (layer.endUs <= duration && layer.startUs < duration) {
            return layer;
        }

        return { ...layer, startUs: Math.min(layer.startUs, duration - 1), endUs: Math.min(layer.endUs, duration) };
    });
    return { ...project, layers: { ...stack, order, media } };
}
