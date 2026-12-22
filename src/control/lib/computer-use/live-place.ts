import { loadCanvas } from "@genesiscz/utils/image/canvas";

/** A picture of a window, and how many pixels one point of the screen has in it. */
export interface PlacePicture {
    bytes: Uint8Array;
    width: number;
    height: number;
    scale: number;
}

/** Half the side of the area that must look the same, in points. A button is about this high. */
const REACH = 24;
/** A pixel this different is another colour, and not the same edge drawn again. */
const OTHER_COLOUR = 40;
/** Edges of text and shapes are drawn a little differently each time. */
const LOOSE_SHARE = 0.01;

async function area({ bytes, width, height, scale }: PlacePicture, at: { x: number; y: number }) {
    const { createCanvas, loadImage } = await loadCanvas();
    const image = await loadImage(Buffer.from(bytes));
    const reach = Math.round(REACH * scale);
    const canvas = createCanvas(2 * reach, 2 * reach);
    const context = canvas.getContext("2d");
    context.drawImage(image, reach - Math.round(at.x * width), reach - Math.round(at.y * height));
    return context.getImageData(0, 0, 2 * reach, 2 * reach).data;
}

/**
 * True when the area around a place, given as a share of the window, looks the same in both pictures. A window that
 * repaints somewhere else, such as its title bar or a clock, keeps its places.
 */
export async function samePlace(before: PlacePicture, now: PlacePicture, at: { x: number; y: number }) {
    if (before.width !== now.width || before.height !== now.height || before.scale !== now.scale) {
        return false;
    }
    const [a, b] = await Promise.all([area(before, at), area(now, at)]);
    let different = 0;
    for (let i = 0; i < a.length; i += 4) {
        const far = (channel: number) => Math.abs(a[i + channel] - b[i + channel]) > OTHER_COLOUR;
        if (far(0) || far(1) || far(2) || far(3)) {
            different++;
        }
    }
    return different <= (a.length / 4) * LOOSE_SHARE;
}
