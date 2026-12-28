import { runVideoCommand } from "@genesiscz/utils/video/process";
import type { Box, FactOf } from "./facts";

/** How bright the picture is and how busy, in a coarse grid: what a text needs to know about the place it stands on. */

const GRID = { columns: 16, rows: 9 };
/** Each cell is measured on so many points in each direction. */
const POINTS = 4;
const WIDTH = GRID.columns * POINTS;
const FRAME = WIDTH * GRID.rows * POINTS;

export type LightFact = FactOf<"light">;

const hex = (value: number) =>
    Math.round(Math.min(255, Math.max(0, value)))
        .toString(16)
        .padStart(2, "0");

/** The cells of one small grey picture. */
export function cellsOf(frame: Uint8Array): Pick<LightFact, "mean" | "rough"> {
    let mean = "";
    let rough = "";

    for (let row = 0; row < GRID.rows; row++) {
        for (let column = 0; column < GRID.columns; column++) {
            const points: number[] = [];

            for (let y = 0; y < POINTS; y++) {
                for (let x = 0; x < POINTS; x++) {
                    points.push(frame[(row * POINTS + y) * WIDTH + column * POINTS + x]);
                }
            }

            const middle = points.reduce((sum, value) => sum + value, 0) / points.length;
            mean += hex(middle);
            rough += hex(Math.sqrt(points.reduce((sum, value) => sum + (value - middle) ** 2, 0) / points.length));
        }
    }

    return { mean, rough };
}

/** One reading for each second. */
export async function lightFacts(movie: string, signal?: AbortSignal): Promise<LightFact[]> {
    const chunks: Uint8Array[] = [];
    await runVideoCommand({
        command: [
            ...["ffmpeg", "-v", "error", "-nostdin", "-i", movie, "-an"],
            ...[
                "-vf",
                `fps=1:round=up,scale=${WIDTH}:${GRID.rows * POINTS}:flags=area,format=gray`,
                "-f",
                "rawvideo",
                "-",
            ],
        ],
        signal,
        timeoutMs: 10 * 60_000,
        onStdout: (chunk) => {
            chunks.push(chunk.slice());
        },
    });
    const all = Buffer.concat(chunks);
    return Array.from({ length: Math.floor(all.length / FRAME) }, (_, index) => ({
        kind: "light",
        atSec: index,
        columns: GRID.columns,
        ...cellsOf(all.subarray(index * FRAME, (index + 1) * FRAME)),
    }));
}

/** A part of the source and what is seen there: 0..255 bright, and how much the points of it differ. */
export interface LitCell {
    box: Box;
    bright: number;
    rough: number;
}

export function litCells({ columns, mean, rough }: LightFact): LitCell[] {
    const rows = mean.length / 2 / columns;
    const at = (list: string, index: number) => Number.parseInt(list.slice(index * 2, index * 2 + 2), 16);
    return Array.from({ length: mean.length / 2 }, (_, index) => ({
        box: {
            x: (index % columns) / columns,
            y: Math.floor(index / columns) / rows,
            width: 1 / columns,
            height: 1 / rows,
        },
        bright: at(mean, index),
        rough: at(rough, index),
    }));
}

const linear = (value: number) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);

/** The luminance that WCAG compares, 0..1, of a grey of the movie or of a colour. */
export const greyLight = (grey: number) => linear(grey / 255);
export function colorLight(color: string): number {
    const [red, green, blue] = [1, 3, 5].map((at) => linear(Number.parseInt(color.slice(at, at + 2), 16) / 255));
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** 1 is the same, 21 is black on white. */
export const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
