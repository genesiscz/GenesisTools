import { frameCrop } from "@genesiscz/utils/recording-editor/check";
import { focusAt } from "@genesiscz/utils/recording-editor/focus-track";
import { layerOrderOf, type MediaLayer } from "@genesiscz/utils/recording-editor/layers";
import { canvasShape, type EditProject } from "@genesiscz/utils/recording-editor/project";
import type { Box } from "../facts";

/** One part of the source picture and where it stands in the finished one. The later ones lie over the earlier ones. */
export interface View {
    name: string;
    /** 0..1 of the source. */
    shows: Box;
    /** 0..1 of the finished picture. */
    stands: Box;
}

const WHOLE: Box = { x: 0, y: 0, width: 1, height: 1 };

/** The place of a layer that moves, evenly between its two nearest points. */
function placeOf(layer: MediaLayer, us: number) {
    const keys = [...(layer.track ?? [])].sort((a, b) => a.atUs - b.atUs);
    const next = keys.findIndex((key) => key.atUs > us);
    const from = next < 0 ? keys.at(-1) : keys[Math.max(0, next - 1)];

    if (!from) {
        return { x: layer.x, y: layer.y, width: layer.width, crop: layer.crop ?? WHOLE };
    }

    const to = next > 0 ? keys[next] : from;
    const t = to === from ? 0 : (us - from.atUs) / (to.atUs - from.atUs);
    const mix = (a: number, b: number) => a + (b - a) * t;
    const a = from.crop ?? layer.crop ?? WHOLE;
    const b = to.crop ?? a;
    return {
        x: mix(from.x, to.x),
        y: mix(from.y, to.y),
        width: mix(from.width, to.width),
        crop: {
            x: mix(a.x, b.x),
            y: mix(a.y, b.y),
            width: mix(a.width, b.width),
            height: mix(a.height, b.height),
        },
    };
}

function layerView(project: EditProject, layer: MediaLayer, us: number): View {
    const { source } = project;
    const canvas = canvasShape(project);
    const { x, y, width, crop } = placeOf(layer, us);
    const shape = (crop.width * source.width) / (crop.height * source.height);
    const height = (width * canvas.width) / shape / canvas.height;
    return {
        name: layer.name ?? "layer",
        shows: crop,
        stands: { x: x - width / 2, y: y - height / 2, width, height },
    };
}

function mainView(project: EditProject, us: number): View {
    const track = project.frame?.layout?.focusTrack;
    const { by, ...shows } = frameCrop(project, undefined, track ? focusAt(track, us) : undefined);
    const canvas = canvasShape(project);
    const shape = (shows.width * project.source.width) / (shows.height * project.source.height);
    const aspect = canvas.width / canvas.height;
    const width = by.length > 0 ? 1 : Math.min(1, shape / aspect);
    const height = by.length > 0 ? 1 : Math.min(1, aspect / shape);
    return { name: "picture", shows, stands: { x: (1 - width) / 2, y: (1 - height) / 2, width, height } };
}

/** Which parts of the source a second of the clip shows, and where. A zoom of the finished picture is left out. */
export function viewsAt(project: EditProject, clipSec: number): View[] {
    const us = clipSec * 1e6;
    const media = new Map((project.layers?.media ?? []).map((layer) => [layer.id, layer]));
    const layers = layerOrderOf(project)
        .flatMap(({ id }) => media.get(id) ?? [])
        .filter(
            (layer) =>
                layer.source === "movie" &&
                layer.behind !== "person" &&
                !layer.hidden &&
                us >= layer.startUs &&
                us < layer.endUs
        );
    return [mainView(project, us), ...layers.map((layer) => layerView(project, layer, us))];
}

const within = (point: { x: number; y: number }, box: Box) =>
    point.x >= box.x && point.x <= box.x + box.width && point.y >= box.y && point.y <= box.y + box.height;

export function carried(box: Box, { shows, stands }: View): Box {
    return {
        x: stands.x + ((box.x - shows.x) / shows.width) * stands.width,
        y: stands.y + ((box.y - shows.y) / shows.height) * stands.height,
        width: (box.width / shows.width) * stands.width,
        height: (box.height / shows.height) * stands.height,
    };
}

export interface Shown {
    view: View;
    /** Where the whole box would stand; a part of it can be outside. */
    box: Box;
    /** How much of its width and of its height a viewer sees, 0..1. */
    across: number;
    down: number;
}

const POINTS = 24;

/** Where a box of the source shows in the finished picture: once for each view that shows some of it. */
export function shownIn(views: readonly View[], box: Box): Shown[] {
    return views.flatMap((view, index) => {
        const place = carried(box, view);
        const above = views.slice(index + 1);
        const visible = (x: number, y: number) =>
            within({ x, y }, WHOLE) &&
            within({ x, y }, view.stands) &&
            !above.some((other) => within({ x, y }, other.stands));
        const share = (at: (step: number) => boolean) =>
            Array.from({ length: POINTS }, (_, step) => at((step + 0.5) / POINTS)).filter(Boolean).length / POINTS;
        const middle = share((step) => visible(place.x + place.width * step, place.y + place.height / 2));
        const rows = Array.from({ length: 5 }, (_, row) => place.y + (place.height * (row + 0.5)) / 5);
        const seenAt = Array.from(
            { length: POINTS },
            (_, step) => place.x + (place.width * (step + 0.5)) / POINTS
        ).find((x) => rows.some((y) => visible(x, y)));
        const down = seenAt === undefined ? 0 : share((step) => visible(seenAt, place.y + place.height * step));
        // Where the middle is covered, the width is read on the rows that the probe for the height looks at.
        const across =
            middle > 0 || down === 0
                ? middle
                : Math.max(...rows.map((y) => share((step) => visible(place.x + place.width * step, y))));
        return across > 0 && down > 0 ? [{ view, box: place, across, down }] : [];
    });
}
