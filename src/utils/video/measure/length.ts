import type { Channel, Subject } from "./channel";
import type { Path } from "./steady";

/** A length that somebody knows, as he drew it on the picture. The errors are as wide as an error bar. */
export interface Length {
    pixels: number;
    pixelsError: number;
    metres: number;
    metresError: number;
    /** Where the metres come from: "suit drawing". */
    source: string;
}

/** The part of any distance that the length leaves open, 0..1. */
export const openPartOf = ({ pixels, pixelsError, metres, metresError }: Length): number =>
    Math.hypot(pixelsError / pixels, metresError / metres);

/** How high the thing is over its lowest place, in metres. `upDeg` is how far "up" leans to the right in the picture. */
export function inMetres(path: Path, length: Length, { of, upDeg = 0 }: { of: Subject; upDeg?: number }): Channel {
    const perPixel = length.metres / length.pixels;
    const lean = (upDeg * Math.PI) / 180;
    const values = path.x.map((x, i) => (x * Math.sin(lean) - path.y[i] * Math.cos(lean)) * perPixel);
    const lowest = values.reduce((low, value) => (value < low ? value : low), Number.POSITIVE_INFINITY);
    return {
        name: "thing.height",
        of,
        clock: path.clock,
        values: values.map((value) => value - lowest),
        noise: path.noise * perPixel,
    };
}
