import { namingMatte, textSizeMax } from "./behind";
import { cameraHiddenId } from "./camera";
import { denoiseSchema } from "./denoise";
import { laterKeys } from "./keys";
import { textAnimateOf } from "./overlays";
import { CLIP_SPEED, timeToUs } from "./plan";
import type { CursorSample, EditOp, EditProject } from "./project";
import { CANVAS_ZOOM_HOLDS_FOCUS, MINIMUM_CLIP_US, newId, placeZoom, TEXT_MAX_CHARS, zoomKeys } from "./project";
import { splitAround } from "./split-text";
import { movedText, relook } from "./text-look-ops";

/**
 * The ops that change an item that exists (a zoom, hidden part, text, shape, clip or lane) by its id, as the editor
 * window's controls and drags do. Each one holds the values inside their ranges the way the window did (a drag past
 * the picture's edge stops at the edge) instead of refusing them, so a drag never fails half way.
 */

type Op<K extends EditOp["op"]> = Extract<EditOp, { op: K }>;

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));

/** A spotlight's dim that equals the default is not written (the window's rule). */
const SPOTLIGHT_DIM = 0.5;

/** The shortest a hidden part, text, shape or camera part may last. */

/** The smallest share of the picture a hidden part's rectangle, or one of its keyframes, is wide or high. */
const MINIMUM_PART_SIDE = 0.01;

interface PartBox {
    x: number;
    y: number;
    width: number;
    height: number;
}

type TrackKey = NonNullable<NonNullable<EditProject["redactions"]>[number]["track"]>[number];

/** A box held inside the picture and at least 1 % wide and high: a drag past the edge stops at the edge. */
function inPicture(box: PartBox): PartBox {
    const width = clamp(box.width, MINIMUM_PART_SIDE, 1);
    const height = clamp(box.height, MINIMUM_PART_SIDE, 1);
    return { x: clamp(box.x, 0, 1 - width), y: clamp(box.y, 0, 1 - height), width, height };
}

/**
 * A tracked part's keyframes after its rectangle moved from `from` to `to`: every key moves by the same amount and its
 * size scales by the same ratio, each held inside the picture, so the part keeps its motion at the place it was put.
 * The editor window moves the keys by the same rule (RedactionTrack.moved), measured from the box it shows.
 */
function movedKeys(keys: readonly TrackKey[], from: PartBox, to: PartBox): TrackKey[] {
    const scaleX = to.width / Math.max(from.width, Number.EPSILON);
    const scaleY = to.height / Math.max(from.height, Number.EPSILON);
    return keys.map((key) => ({
        atUs: key.atUs,
        ...inPicture({
            x: key.x + to.x - from.x,
            y: key.y + to.y - from.y,
            width: key.width * scaleX,
            height: key.height * scaleY,
        }),
    }));
}

function missing(kind: string, id: string, ids: readonly string[]): Error {
    return new Error(`no ${kind} ${id}; ${kind}s: ${ids.join(", ") || "none"}`);
}

export function setZoom(project: EditProject, op: Op<"setZoom">): EditProject {
    const index = project.zooms.findIndex((zoom) => zoom.id === op.id);

    if (index < 0) {
        throw missing(
            "zoom",
            op.id,
            project.zooms.map((zoom) => zoom.id)
        );
    }

    const zoom = project.zooms[index];
    const canvas = zoom.target === "canvas";

    if (canvas && op.mode === "follow") {
        throw new RangeError(CANVAS_ZOOM_HOLDS_FOCUS);
    }

    // Placing the focus by hand makes a zoom that followed the cursor a manual one, unless the op names the mode. A
    // canvas zoom saved with follow before the rule renders at its focus, so a change to it stores that manual mode.
    const mode = canvas ? "manual" : (op.mode ?? (op.focus ? "manual" : zoom.mode));
    // A tuned auto zoom becomes the user's: dropping origin keeps it through a later autoZoom.
    // Another strength or aim without keys ends its movement, as a new place does for a layer and a text.
    const { origin: _origin, track: old, ...own } = zoom;
    const track = op.track ? zoomKeys(op.track) : op.scale === undefined && !op.focus ? old : undefined;
    const next = {
        ...own,
        mode,
        ...(track && track.length > 0 ? { track } : {}),
        ...(op.scale === undefined ? {} : { scale: clamp(op.scale, 1, 4) }),
        ...(op.focus ? { focusX: clamp(op.focus.x, 0, 1), focusY: clamp(op.focus.y, 0, 1) } : {}),
        ...(op.easeInMs === undefined ? {} : { easeInMs: Math.round(clamp(op.easeInMs, 0, 5000)) }),
        ...(op.easeOutMs === undefined ? {} : { easeOutMs: Math.round(clamp(op.easeOutMs, 0, 5000)) }),
    };
    return { ...project, zooms: project.zooms.map((item, at) => (at === index ? next : item)) };
}

export function setRedaction(project: EditProject, op: Op<"setRedaction">): EditProject {
    const list = project.redactions ?? [];
    const item = list.find((redaction) => redaction.id === op.id);

    if (!item) {
        throw missing(
            "hidden part",
            op.id,
            list.map((redaction) => redaction.id)
        );
    }

    const rect = inPicture(op.rect ?? item);
    const {
        track: oldTrack,
        label: oldLabel,
        follow: oldFollow,
        dim: oldDim,
        cutout: oldCutout,
        fadeMs: oldFadeMs,
        cell: oldCell,
        dimAround: oldDimAround,
        ...rest
    } = item;
    // R5 5 redaction edges: -1 and 0 go back to the defaults.
    const fadeMs = op.fadeMs === undefined ? oldFadeMs : op.fadeMs < 0 ? undefined : op.fadeMs;
    const cell = op.cell === undefined ? oldCell : op.cell < 2 ? undefined : op.cell;
    const label = op.label === undefined ? oldLabel : op.label.trim().slice(0, 60) || undefined;
    const follow = op.follow === undefined ? oldFollow : op.follow || undefined;
    const dim =
        op.dim === undefined ? oldDim : Math.abs(op.dim - SPOTLIGHT_DIM) < 0.005 ? undefined : clamp(op.dim, 0.2, 0.95);
    const cutout = op.cutout ?? oldCutout;
    // R8 11: 0 makes the edge sharp again.
    const dimAround = op.dimAround === undefined ? oldDimAround : op.dimAround || undefined;
    // The renderers place a part with keyframes by its keys alone, so a new rect moves the keys with it, and a track
    // sent with the op (the editor's, already moved) replaces them; [] makes the part fixed at its rect.
    const track = op.track
        ? op.track.map(({ at, ...box }) => ({ atUs: timeToUs(at), ...inPicture(box) })).sort((a, b) => a.atUs - b.atUs)
        : op.rect && oldTrack?.length
          ? movedKeys(oldTrack, item, rect)
          : oldTrack;
    const keyed = track && track.length > 0 ? track : undefined;

    if (follow && keyed && (op.follow || op.track)) {
        throw new Error(
            `hidden part ${op.id} follows its text through ${keyed.length} keyframes, so it cannot follow the cursor too; send track: [] with follow: true to make it a fixed part that follows the cursor`
        );
    }

    const next = {
        ...rest,
        ...rect,
        ...(keyed ? { track: keyed } : {}),
        ...(op.style ? { style: op.style } : {}),
        ...(label === undefined ? {} : { label }),
        ...(follow === undefined ? {} : { follow }),
        ...(dim === undefined ? {} : { dim }),
        ...(cutout === undefined ? {} : { cutout }),
        ...(fadeMs === undefined ? {} : { fadeMs }),
        ...(cell === undefined ? {} : { cell }),
        ...(dimAround === undefined ? {} : { dimAround }),
    };
    return { ...project, redactions: list.map((redaction) => (redaction.id === op.id ? next : redaction)) };
}

export function setText(project: EditProject, op: Op<"setText">): EditProject {
    const list = project.texts ?? [];
    const item = list.find((note) => note.id === op.id);

    if (!item) {
        throw missing(
            "text",
            op.id,
            list.map((note) => note.id)
        );
    }

    const text = op.text === undefined ? item.text : op.text.trim();

    if (!text) {
        throw new RangeError("a text needs words; delete it with untext instead");
    }

    // R5 10: said aloud, never cut without a word (a long callout lost its end that way).
    if (text.length > TEXT_MAX_CHARS) {
        throw new RangeError(
            `a text holds at most ${TEXT_MAX_CHARS} characters (this one has ${text.length}); split it into two texts`
        );
    }

    const block = op.block ? { ...item.block, ...op.block } : item.block;
    const behind = op.behind === undefined ? item.behind : op.behind === "none" ? undefined : op.behind;
    const { behind: _behind, ...old } = item;
    const next = {
        ...old,
        text,
        ...(op.x === undefined ? {} : { x: clamp(op.x, 0, 1) }),
        ...(op.y === undefined ? {} : { y: clamp(op.y, 0, 1) }),
        size: clamp(op.size ?? item.size, 0.02, textSizeMax({ text, behind })),
        ...(op.style ? { style: op.style } : {}),
        // R5 10 multi-line texts
        ...(block && Object.keys(block).length > 0 ? { block } : {}),
        ...(behind ? { behind } : {}),
    };

    // R4 6 animated texts: "fade" with no length goes back to the default (no key).
    if (op.animate) {
        const animate = textAnimateOf(op.animate);
        delete next.animate;
        Object.assign(next, animate ? { animate } : {});
    }

    // A text that is put somewhere by hand stays there.
    if (op.track === undefined && (op.x !== undefined || op.y !== undefined)) {
        delete next.track;
    }

    const looked = relook(project, { before: item, note: next, change: op });
    return {
        ...namingMatte(looked.project, behind),
        texts: list.map((note) => (note.id === op.id ? looked.note : note)),
    };
}

/** A text that a cut goes through ends where the cut begins, and the rest comes back after it (split-text.ts). */
export function splitText(project: EditProject, op: Op<"splitText">): EditProject {
    const list = project.texts ?? [];
    const item = list.find((note) => note.id === op.id);

    if (!item) {
        throw missing(
            "text",
            op.id,
            list.map((note) => note.id)
        );
    }

    const pieces = splitAround(
        {
            from: item.startUs / 1e6,
            to: item.endUs / 1e6,
            text: item.text,
            words: item.words?.map((word) => ({ from: word.fromUs / 1e6, to: word.toUs / 1e6 })),
        },
        { from: timeToUs(op.at) / 1e6, to: timeToUs(op.resume) / 1e6 }
    );

    if (!pieces) {
        return project;
    }

    // Two things of one id are one thing to every later op, and the second one is overwritten.
    const taken = [list, project.layers?.media ?? [], project.zooms].flat();

    if (pieces.length > 1 && taken.some((thing) => thing.id === op.into)) {
        throw new RangeError(`${op.into} is the id of something else; give the second piece an unused one`);
    }

    const made = pieces.map((piece, index) => {
        const { words: _words, ...rest } = item;
        return {
            ...rest,
            id: index === 0 ? item.id : (op.into ?? newId("t")),
            startUs: Math.round(piece.from * 1e6),
            endUs: Math.round(piece.to * 1e6),
            text: piece.text,
            ...(piece.words
                ? {
                      words: piece.words.map((word) => ({
                          fromUs: Math.round(word.from * 1e6),
                          toUs: Math.round(word.to * 1e6),
                      })),
                  }
                : {}),
        };
    });
    return { ...project, texts: list.flatMap((note) => (note.id === op.id ? made : [note])) };
}

export function setShape(project: EditProject, op: Op<"setShape">): EditProject {
    const list = project.shapes ?? [];
    const item = list.find((shape) => shape.id === op.id);

    if (!item) {
        throw missing(
            "shape",
            op.id,
            list.map((shape) => shape.id)
        );
    }

    const { appear: oldAppear, track, ...rest } = item;
    // Placed by hand, it stops following what it marked.
    const follows = track && !op.start && !op.end;
    const appear = op.appear === undefined ? oldAppear : op.appear === "draw" ? undefined : op.appear;
    const next = {
        ...rest,
        ...(op.kind ? { kind: op.kind } : {}),
        ...(op.start ? { x1: clamp(op.start.x, 0, 1), y1: clamp(op.start.y, 0, 1) } : {}),
        ...(op.end ? { x2: clamp(op.end.x, 0, 1), y2: clamp(op.end.y, 0, 1) } : {}),
        ...(op.color ? { color: op.color.toUpperCase() } : {}),
        ...(op.width === undefined ? {} : { width: clamp(op.width, 0.002, 0.03) }),
        ...(appear === undefined ? {} : { appear }),
        ...(follows ? { track } : {}),
    };
    return { ...project, shapes: list.map((shape) => (shape.id === op.id ? next : shape)) };
}

function clipIndex(project: EditProject, id: string): number {
    const index = project.clips.findIndex((clip) => clip.id === id);

    if (index < 0) {
        throw missing(
            "clip",
            id,
            project.clips.map((clip) => clip.id)
        );
    }

    return index;
}

/** Moves a clip's edges (source µs): held inside the movie and at least one frame long, as a drag of its edge is. */
export function trimClip(project: EditProject, op: { clip: string; fromUs?: number; toUs?: number }): EditProject {
    const index = clipIndex(project, op.clip);
    const clip = { ...project.clips[index] };

    if (op.fromUs !== undefined) {
        clip.fromUs = Math.max(0, Math.min(op.fromUs, clip.toUs - MINIMUM_CLIP_US));
    }

    if (op.toUs !== undefined) {
        clip.toUs = Math.min(project.source.durationUs, Math.max(op.toUs, clip.fromUs + MINIMUM_CLIP_US));
    }

    return { ...project, clips: project.clips.map((each, at) => (at === index ? clip : each)) };
}

export function deleteClip(project: EditProject, id: string): EditProject {
    const index = clipIndex(project, id);

    if (project.clips.length === 1) {
        throw new RangeError("the last clip cannot be deleted");
    }

    return { ...project, clips: project.clips.filter((_, at) => at !== index) };
}

/**
 * Puts a clip at another place in the playing order; 0 is the first. The movie then plays out of its own order there, as
 * a replay does. What stands in the source (zooms, texts, words) goes with it, and so does the clip's own transition.
 */
export function moveClip(project: EditProject, op: Op<"moveClip">): EditProject {
    const index = clipIndex(project, op.clip);
    const clips = project.clips.filter((_, at) => at !== index);
    clips.splice(clamp(op.to, 0, clips.length), 0, project.clips[index]);
    return { ...project, clips };
}

export function clipSpeed(project: EditProject, op: Op<"clipSpeed">): EditProject {
    const index = clipIndex(project, op.clip);
    const speed = clamp(op.factor, CLIP_SPEED.min, CLIP_SPEED.max);
    return { ...project, clips: project.clips.map((clip, at) => (at === index ? { ...clip, speed } : clip)) };
}

/** A copy that would be seen for less than this is none (an item that is shorter itself needs only its own length). */
const SEEN_COPY_US = 500_000;

/** Where a copy of an item starts: the first moment after it that plays, because a copy in a cut part is never seen. */
function startAfter(project: EditProject, item: { startUs: number; endUs: number }): number {
    const needed = Math.min(item.endUs - item.startUs, SEEN_COPY_US);
    const starts = project.clips
        .map((clip) => ({ fromUs: Math.max(clip.fromUs, item.endUs), toUs: clip.toUs }))
        .filter(({ fromUs, toUs }) => toUs - fromUs >= needed)
        .map(({ fromUs }) => fromUs);

    if (starts.length === 0) {
        throw new RangeError("the movie plays nothing after it, so a copy would never be seen");
    }

    return Math.min(...starts);
}

/** A copy of an item right after it, with a new id; a zoom's copy goes after any zoom it would meet. */
export function duplicateItem(project: EditProject, id: string): EditProject {
    const durationUs = project.source.durationUs;
    const after = <T extends { id: string; startUs: number; endUs: number }>(item: T, newItemId: string): T => {
        const startUs = startAfter(project, item);
        return {
            ...item,
            id: newItemId,
            startUs,
            endUs: Math.min(durationUs, startUs + item.endUs - item.startUs),
        };
    };

    const zoom = project.zooms.find((item) => item.id === id);

    if (zoom) {
        const startUs = startAfter(project, zoom);
        const span = placeZoom(project, startUs, startUs + (zoom.endUs - zoom.startUs), zoom.target);

        if (!span) {
            throw new RangeError("no room after this zoom for a copy; zooms cannot overlap");
        }

        // A copy is the user's own zoom, so a later autoZoom keeps it.
        const { origin: _origin, ...own } = zoom;
        const track = own.track ? { track: laterKeys(own.track, span.startUs - zoom.startUs) } : {};
        const zooms = [...project.zooms, { ...own, ...track, id: newId("z"), ...span }].sort(
            (a, b) => a.startUs - b.startUs
        );
        return { ...project, zooms };
    }

    const redaction = project.redactions?.find((item) => item.id === id);

    if (redaction) {
        return { ...project, redactions: [...(project.redactions ?? []), after(redaction, newId("r"))] };
    }

    const text = project.texts?.find((item) => item.id === id);

    if (text) {
        const copy = after(text, newId("t"));
        return { ...project, texts: [...(project.texts ?? []), movedText(copy, copy.startUs - text.startUs)] };
    }

    const shape = project.shapes?.find((item) => item.id === id);

    if (shape) {
        return { ...project, shapes: [...(project.shapes ?? []), after(shape, newId("s"))] };
    }

    const hidden = project.camera?.hidden.find((item) => item.id === id);

    if (project.camera && hidden) {
        const copy = after(hidden, cameraHiddenId());
        return {
            ...project,
            camera: {
                ...project.camera,
                hidden: [...project.camera.hidden, copy].sort((a, b) => a.startUs - b.startUs),
            },
        };
    }

    throw new Error(`no zoom, hidden part, text, shape or camera part ${id} to duplicate`);
}

/** The circles Circle Every Click made: a circle that starts within 0.1 s of a recorded click. */
export function clickCircleIds(project: EditProject, samples: readonly CursorSample[]): Set<string> {
    const clicks = samples.filter((sample) => sample.click).map((sample) => Math.round(sample.ms * 1000));
    return new Set(
        (project.shapes ?? [])
            .filter((shape) => shape.kind === "circle" && clicks.some((us) => Math.abs(us - shape.startUs) <= 100_000))
            .map((shape) => shape.id)
    );
}

export function removeClickCircles(project: EditProject, samples: readonly CursorSample[]): EditProject {
    const ids = clickCircleIds(project, samples);

    if (ids.size === 0) {
        throw new RangeError("there is no click circle to remove (a circle that starts at a recorded click)");
    }

    const rest = (project.shapes ?? []).filter((shape) => !ids.has(shape.id));
    const { shapes: _shapes, ...without } = project;
    return rest.length ? { ...project, shapes: rest } : without;
}

/** Deletes a camera-hidden part by its id. */
export function removeCameraHidden(project: EditProject, id: string): EditProject {
    const hidden = project.camera?.hidden ?? [];

    if (!project.camera || !hidden.some((item) => item.id === id)) {
        throw missing(
            "camera part",
            id,
            hidden.map((item) => item.id)
        );
    }

    return { ...project, camera: { ...project.camera, hidden: hidden.filter((item) => item.id !== id) } };
}

/**
 * The corners, in 0...1 of the picture, of a square in pixels round `at` whose half side is `radius` times the
 * picture's short side, so the circle drawn in it is round on any picture shape. Near an edge the square moves
 * inward and keeps its size, so the circle is never cut flat.
 */
export function circleAround(
    at: { x: number; y: number },
    radius: number,
    picture: { width: number; height: number }
): { start: { x: number; y: number }; end: { x: number; y: number } } {
    const short = Math.min(picture.width, picture.height);
    const half = { x: (radius * short) / picture.width, y: (radius * short) / picture.height };
    const centre = { x: clamp(at.x, half.x, 1 - half.x), y: clamp(at.y, half.y, 1 - half.y) };
    return {
        start: { x: centre.x - half.x, y: centre.y - half.y },
        end: { x: centre.x + half.x, y: centre.y + half.y },
    };
}

/** Where an arrow that points at `at` starts: towards the middle of the picture (the editor window's arrow tail). */
export function arrowTail(at: { x: number; y: number }): { x: number; y: number } {
    const toward = { x: at.x > 0.5 ? -1 : 1, y: at.y > 0.5 ? -1 : 1 };
    return { x: clamp(at.x + toward.x * 0.09, 0, 1), y: clamp(at.y + toward.y * 0.09, 0, 1) };
}

/**
 * Where a new shape goes when the op gives no points: at `at`, else where the pointer is at its start (the cursor
 * track), else the middle. An arrow points at it from towards the middle (arrowTail). A circle goes round it, round
 * in pixels with a radius of 6 % of the picture's short side (circleAround). A box goes round it as 16 % of the
 * picture's width by 12 % of its height, so its shape in pixels follows the picture's shape.
 */
export function placedShape(
    kind: "arrow" | "box" | "circle",
    at: { x: number; y: number },
    picture: { width: number; height: number }
): { start: { x: number; y: number }; end: { x: number; y: number } } {
    if (kind === "arrow") {
        return { start: arrowTail(at), end: { x: at.x, y: at.y } };
    }

    if (kind === "circle") {
        return circleAround(at, 0.06, picture);
    }

    const unit = (value: number) => clamp(value, 0, 1);
    return {
        start: { x: unit(at.x - 0.08), y: unit(at.y - 0.06) },
        end: { x: unit(at.x + 0.08), y: unit(at.y + 0.06) },
    };
}

/**
 * The pointer's place at a moment of the cursor track (the window's `CursorTrack.point`): between two samples it
 * moves over the last 16.7 ms before the later one.
 */
export function cursorPointAt(samples: readonly CursorSample[], ms: number): { x: number; y: number } | undefined {
    if (samples.length === 0) {
        return undefined;
    }

    const next = samples.findIndex((sample) => sample.ms >= ms);

    if (next === 0) {
        return { x: samples[0].x, y: samples[0].y };
    }

    if (next < 0) {
        const last = samples[samples.length - 1];
        return { x: last.x, y: last.y };
    }

    const a = samples[next - 1];
    const b = samples[next];
    const start = Math.max(a.ms, b.ms - 16.7);

    if (!(ms > start && b.ms > start)) {
        return { x: a.x, y: a.y };
    }

    const f = (ms - start) / (b.ms - start);
    return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
}

/**
 * One track's noise reduction, the editor's Audio tab rules: a track in or out of the cleaned tracks (every track is
 * no list, no track left is off), or a track's own strength in whole dB (with one track it is the base strength, and a
 * strength equal to the base is not written). Turning a track on turns the sound on. The movie's track count is the
 * measured `audioTracks`, else the op's `trackCount`; with neither the op is refused, because a guessed count of 1
 * kept every track cleaned when one was turned off.
 */
export function denoiseTrack(project: EditProject, op: Op<"denoise">, measured: { audioTracks?: number }): EditProject {
    const track = op.track ?? 0;
    const count = measured.audioTracks ?? op.trackCount;

    if (count === undefined) {
        throw new RangeError("a denoise op with a track needs the movie's track count (trackCount)");
    }

    const settings = denoiseSchema.parse({ ...project.audio.denoise });
    const audio = { ...project.audio, include: op.on === false ? project.audio.include : true };

    if (op.on !== undefined) {
        const tracks = new Set(
            project.audio.denoise ? (settings.tracks ?? Array.from({ length: count }, (_, index) => index)) : []
        );

        if (op.on) {
            tracks.add(track);
        } else {
            tracks.delete(track);
        }

        if (tracks.size === 0) {
            const { denoise: _denoise, ...rest } = audio;
            return { ...project, audio: rest };
        }

        const every = Array.from({ length: count }, (_, index) => index).every((index) => tracks.has(index));
        const { tracks: _tracks, ...rest } = settings;
        const denoise = every ? rest : { ...rest, tracks: [...tracks].sort((a, b) => a - b) };
        return { ...project, audio: { ...audio, denoise } };
    }

    if (op.reductionDb === undefined) {
        throw new RangeError("a denoise op with a track needs on or reductionDb");
    }

    const db = clamp(Math.round(op.reductionDb), 1, 40);

    if (count <= 1) {
        return { ...project, audio: { ...audio, denoise: { ...settings, reductionDb: db } } };
    }

    const { [String(track)]: _old, ...others } = settings.trackReductionDb ?? {};
    const map = db === settings.reductionDb ? others : { ...others, [String(track)]: db };
    const { trackReductionDb: _map, ...rest } = settings;
    const denoise = Object.keys(map).length ? { ...rest, trackReductionDb: map } : rest;
    return { ...project, audio: { ...audio, denoise } };
}
