import type { SKRSContext2D } from "@napi-rs/canvas";
import { fontOf, type Letters } from "./canvas";
import { darker } from "./colors";

export interface TypeOptions {
    x: number;
    /** The middle of the letters, not the line they stand on. */
    y: number;
    size: number;
    color: string;
    letters?: Letters;
    align?: "left" | "center" | "right";
    /** The text gets smaller until it fits. */
    maxWidth?: number;
    /** A line around the letters. */
    edge?: { color: string; width: number };
    /** How thick the letters are, in pixels: they stand on a darker body, as the buttons of the app do. */
    depth?: number;
    depthColor?: string;
}

/** The size at which a text fits, and how wide it is then. */
export function measured(
    context: SKRSContext2D,
    text: string,
    options: Pick<TypeOptions, "size" | "letters" | "maxWidth">
) {
    const { letters = "loud", maxWidth } = options;
    context.font = `${options.size}px ${fontOf(letters)}`;
    const wide = context.measureText(text).width;
    const share = maxWidth && wide > maxWidth ? maxWidth / wide : 1;
    return { size: options.size * share, width: wide * share };
}

export function type(context: SKRSContext2D, text: string, options: TypeOptions): void {
    const { x, y, color, letters = "loud", align = "center", edge, depth = 0 } = options;
    const { size } = measured(context, text, options);
    const base = y + size * 0.36;
    context.save();
    context.font = `${size}px ${fontOf(letters)}`;
    context.textAlign = align;
    context.textBaseline = "alphabetic";
    context.lineJoin = "round";
    context.fillStyle = options.depthColor ?? darker(color, 0.45);
    context.strokeStyle = context.fillStyle;

    if (edge) {
        context.lineWidth = edge.width * 2;
    }

    // From far to near in steps of two pixels, so that the body of the letters has no gaps.
    for (let step = depth; step > 0; step -= 2) {
        if (edge) {
            context.strokeStyle = edge.color;
            context.strokeText(text, x, base + step);
        }

        context.fillText(text, x, base + step);
    }

    if (edge) {
        context.strokeStyle = edge.color;
        context.strokeText(text, x, base);
    }

    context.fillStyle = color;
    context.fillText(text, x, base);
    context.restore();
}

/** Words on lines that are at most so wide. */
export function wrapped(
    context: SKRSContext2D,
    text: string,
    options: { size: number; letters?: Letters; maxWidth: number }
): string[] {
    context.font = `${options.size}px ${fontOf(options.letters ?? "loud")}`;
    const lines: string[] = [];

    for (const word of text.split(/\s+/)) {
        const longer = [lines.at(-1), word].filter(Boolean).join(" ");

        if (lines.length > 0 && context.measureText(longer).width <= options.maxWidth) {
            lines[lines.length - 1] = longer;
        } else {
            lines.push(word);
        }
    }

    return lines;
}
