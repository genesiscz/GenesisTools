import type { SKRSContext2D } from "@napi-rs/canvas";
import type { Picture } from "../../studio/drawing";
import { stickerOf } from "../../studio/paint/sticker";
import { measured, type, wrapped } from "../../studio/paint/type";

/** What the looks share: fitting fat words, laying a still over a box and standing a head on it. */

export const INK = "#16161D";
export const PAPER = "#FFFFFF";
const LINE = 1.06;

export interface Fitted {
    lines: string[];
    size: number;
    /** How high the lines stand together. */
    tall: number;
}

/** The words as large as they fit in a box. */
export function fitted(context: SKRSContext2D, text: string, width: number, height: number): Fitted {
    const linesAt = (size: number) => wrapped(context, text, { size, maxWidth: width });
    const least = height * 0.14;

    for (let size = height * 0.62; size > least; size *= 0.94) {
        const lines = linesAt(size);
        const isIn = lines.every((line) => measured(context, line, { size }).width <= width);

        if (isIn && lines.length * size * LINE <= height) {
            return { lines, size, tall: lines.length * size * LINE };
        }
    }

    const lines = linesAt(least);
    return { lines, size: least, tall: lines.length * least * LINE };
}

/** White fat letters with a dark line and body, one line under the other. */
export function words(
    context: SKRSContext2D,
    { lines, size }: Fitted,
    { x, top, align, color = PAPER }: { x: number; top: number; align: "left" | "center"; color?: string }
): void {
    for (const [index, line] of lines.entries()) {
        type(context, line, {
            ...{ x, y: top + size * LINE * (index + 0.5), size, color, align },
            ...{ edge: { color: INK, width: size * 0.09 }, depth: size * 0.08, depthColor: INK },
        });
    }
}

/** A still over the whole of a box, cut at its sides. */
export function cover(
    context: SKRSContext2D,
    picture: Picture,
    { x, y, width, height }: { x: number; y: number; width: number; height: number }
): void {
    const share = Math.max(width / picture.width, height / picture.height);
    const [wide, tall] = [picture.width * share, picture.height * share];
    context.save();
    context.beginPath();
    context.rect(x, y, width, height);
    context.clip();
    context.drawImage(picture, x + (width - wide) / 2, y + (height - tall) / 2, wide, tall);
    context.restore();
}

/** The heads side by side, standing on `floor`, between `left` and `right`. */
export function heads(
    context: SKRSContext2D,
    pictures: readonly Picture[],
    { left, right, floor, most }: { left: number; right: number; floor: number; most: number }
): void {
    const room = (right - left) / Math.max(1, pictures.length);
    const wide = Math.round(Math.min(most, room * 1.08));

    for (const [index, head] of pictures.entries()) {
        const { canvas, margin } = stickerOf(head, { width: wide, edge: 10, shadow: 18 });
        context.drawImage(canvas, left + room * (index + 0.5) - canvas.width / 2, floor + margin - canvas.height);
    }
}

/** The strong line around the whole picture. */
export function frameLine(context: SKRSContext2D, color: string, width: number, height: number): void {
    const thick = Math.round(height * 0.028);
    context.lineWidth = thick * 2;
    context.strokeStyle = color;
    context.strokeRect(0, 0, width, height);
    context.lineWidth = thick * 0.5;
    context.strokeStyle = INK;
    context.strokeRect(thick + 1, thick + 1, width - 2 * thick - 2, height - 2 * thick - 2);
}
