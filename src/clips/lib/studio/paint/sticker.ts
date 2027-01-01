import type { Canvas } from "@napi-rs/canvas";
import type { Picture } from "../drawing";
import { newCanvas } from "./canvas";

export interface Sticker {
    canvas: Canvas;
    /** How far the edge and the shadow reach over the picture on each side. */
    margin: number;
}

function tinted(picture: Picture, width: number, height: number, color: string): Canvas {
    const canvas = newCanvas(width, height);
    const context = canvas.getContext("2d");
    context.drawImage(picture, 0, 0, width, height);
    context.globalCompositeOperation = "source-in";
    context.fillStyle = color;
    context.fillRect(0, 0, width, height);
    return canvas;
}

const made = new WeakMap<Picture, Map<string, Sticker>>();

/** A cut-out picture with an even edge and a hard shadow, as a sticker has. Made once for each size. */
export function stickerOf(
    picture: Picture,
    { width, edge, color = "#ffffff", shadow = 0 }: { width: number; edge: number; color?: string; shadow?: number }
): Sticker {
    const known = made.get(picture) ?? new Map<string, Sticker>();
    const key = [width, edge, color, shadow].join("/");
    const kept = known.get(key);

    if (kept) {
        return kept;
    }

    const height = Math.round((width * picture.height) / picture.width);
    const margin = Math.ceil(edge + shadow) + 2;
    const canvas = newCanvas(width + 2 * margin, height + 2 * margin);
    const context = canvas.getContext("2d");
    const ring = (shape: Canvas, x: number, y: number) => {
        for (let turn = 0; turn < 40; turn++) {
            const angle = (turn / 40) * 2 * Math.PI;
            context.drawImage(shape, x + Math.cos(angle) * edge, y + Math.sin(angle) * edge);
        }
    };

    if (shadow > 0) {
        const dark = newCanvas(canvas.width, canvas.height);
        const inner = dark.getContext("2d");
        const shape = tinted(picture, width, height, "#000000");

        for (let turn = 0; turn < 40; turn++) {
            const angle = (turn / 40) * 2 * Math.PI;
            inner.drawImage(shape, margin + Math.cos(angle) * edge, margin + shadow + Math.sin(angle) * edge);
        }

        context.globalAlpha = 0.2;
        context.drawImage(dark, 0, 0);
        context.globalAlpha = 1;
    }

    if (edge > 0) {
        ring(tinted(picture, width, height, color), margin, margin);
    }

    context.drawImage(picture, margin, margin, width, height);
    const sticker = { canvas, margin };
    made.set(picture, known.set(key, sticker));
    return sticker;
}
