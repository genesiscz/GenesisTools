import type { SKRSContext2D } from "@napi-rs/canvas";
import type { Box } from "./brush";

export interface Point {
    x: number;
    y: number;
}
/** Where the camera stands: the point of the world in the middle of the picture, and how near it is. */
export interface View extends Point {
    zoom: number;
}
export interface Size {
    width: number;
    height: number;
}
export const PLAIN_VIEW: View = { x: 540, y: 960, zoom: 1 };

/** How a layer sees the camera: far ones (0) hardly move, the actors (1) move as the camera does, near ones move more. */
export function viewOf({ x, y, zoom }: View, depth: number): View {
    return {
        x: PLAIN_VIEW.x + (x - PLAIN_VIEW.x) * depth,
        y: PLAIN_VIEW.y + (y - PLAIN_VIEW.y) * depth,
        zoom: Math.max(0.05, 1 + (zoom - 1) * depth),
    };
}

export function seenBox(view: View, { width, height }: Size): Box {
    const [wide, tall] = [width / 2 / view.zoom, height / 2 / view.zoom];
    return { left: view.x - wide, right: view.x + wide, top: view.y - tall, bottom: view.y + tall };
}

/** Paints a layer in the units of the world, through the camera. */
export function through(
    context: SKRSContext2D,
    { view, depth, size }: { view: View; depth: number; size: Size },
    paint: (box: Box) => void
): void {
    const own = viewOf(view, depth);
    context.save();
    context.translate(size.width / 2, size.height / 2);
    context.scale(own.zoom, own.zoom);
    context.translate(-own.x, -own.y);
    paint(seenBox(own, size));
    context.restore();
}

/** Where a point of a layer is in the picture. */
export function onScreen({ x, y }: Point, view: View, depth: number, size: Size): Point {
    const own = viewOf(view, depth);
    return { x: size.width / 2 + (x - own.x) * own.zoom, y: size.height / 2 + (y - own.y) * own.zoom };
}
