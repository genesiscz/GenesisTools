import type { Box } from "../facts";
import { type Picture, SIZE } from "./pictures";

/**
 * How much the picture jumps across each vertical and horizontal line, averaged over frames: a window's edge jumps in
 * every frame at the same place, and the edges of a moving picture do not. A line counts as far as it is sharper than
 * its surroundings, so a soft shadow, a busy wall and noise come out near 0. The same measure as WebcamFinder.swift.
 */
export interface Lines {
    /** 0..1 of the line left of column `x` over the rows. */
    vertical(x: number, from: number, to: number): number;
    /** 0..1 of the line above row `y` over the columns. */
    horizontal(y: number, from: number, to: number): number;
}

/** A jump of this many grey levels is a full edge. */
const FULL_JUMP = 40;
const AROUND = 5;

export function linesOf(pictures: readonly Picture[]): Lines {
    const { width, height } = SIZE;
    const across = new Float32Array(width * height);
    const down = new Float32Array(width * height);

    for (const picture of pictures) {
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const here = y * width + x;

                if (x >= 2 && x < width - 1) {
                    across[here] += Math.min(FULL_JUMP, Math.abs(picture[here + 1] - picture[here - 2]));
                }

                if (y >= 2 && y < height - 1) {
                    down[here] += Math.min(FULL_JUMP, Math.abs(picture[here + width] - picture[here - 2 * width]));
                }
            }
        }
    }

    const full = FULL_JUMP * pictures.length;
    // Running sums: down each column for vertical lines, along each row for horizontal ones.
    const columns = new Float32Array(width * (height + 1));
    const rows = new Float32Array((width + 1) * height);

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const here = y * width + x;
            const left = across[x >= AROUND ? here - AROUND : here + AROUND];
            const right = across[x + AROUND < width ? here + AROUND : here - AROUND];
            const above = down[y >= AROUND ? here - AROUND * width : here + AROUND * width];
            const below = down[y + AROUND < height ? here + AROUND * width : here - AROUND * width];
            columns[(y + 1) * width + x] = columns[here] + (across[here] - (left + right) / 2) / full;
            rows[y * (width + 1) + x + 1] = rows[y * (width + 1) + x] + (down[here] - (above + below) / 2) / full;
        }
    }

    return {
        vertical(x, from, to) {
            return x <= 0 || x >= width || to <= from
                ? 0
                : (columns[to * width + x] - columns[from * width + x]) / (to - from);
        },
        horizontal(y, from, to) {
            const row = y * (width + 1);
            return y <= 0 || y >= height || to <= from ? 0 : (rows[row + to] - rows[row + from]) / (to - from);
        },
    };
}

/** The sides of a window in points of the small picture; right and bottom are the first point after it. */
export interface Sides {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

export const sidesOf = ({ x, y, width, height }: Box): Sides => ({
    left: Math.round(x * SIZE.width),
    top: Math.round(y * SIZE.height),
    right: Math.min(SIZE.width, Math.round((x + width) * SIZE.width)),
    bottom: Math.min(SIZE.height, Math.round((y + height) * SIZE.height)),
});

const share = (value: number) => Math.round(value * 10_000) / 10_000;

export const boxOf = ({ left, top, right, bottom }: Sides): Box => ({
    x: share(left / SIZE.width),
    y: share(top / SIZE.height),
    width: share((right - left) / SIZE.width),
    height: share((bottom - top) / SIZE.height),
});

const CORNER = 3;

/** How clear each side is that is not the edge of the picture itself. */
export function clearness(lines: Lines, { left, top, right, bottom }: Sides): number[] {
    const side = (from: number, to: number, length: number, strength: (from: number, to: number) => number) => {
        const quarter = Math.max(1, Math.floor((to - from) / 4));
        // The weakest quarter: a window's edge is there all the way, a wall in the game only for a part.
        const weakest = Math.min(
            ...[0, 1, 2, 3].map((part) => {
                const start = Math.min(to - 1, from + part * quarter);
                return strength(start, part === 3 ? to : Math.min(to, start + quarter));
            })
        );
        // The line past the corners: the edge of a window ends there, and a wall goes on.
        const ends = [
            [Math.max(0, from - CORNER - quarter), Math.max(0, from - CORNER)],
            [Math.min(length, to + CORNER), Math.min(length, to + CORNER + quarter)],
        ].filter(([start, end]) => end - start >= 4);
        const beyond = Math.max(0, ...ends.map(([start, end]) => strength(start, end)));
        return 0.6 * strength(from, to) + 0.4 * weakest - 0.5 * beyond;
    };
    const { width, height } = SIZE;
    return [
        ...(left > 0 ? [side(top, bottom, height, (from, to) => lines.vertical(left, from, to))] : []),
        ...(right < width ? [side(top, bottom, height, (from, to) => lines.vertical(right, from, to))] : []),
        ...(top > 0 ? [side(left, right, width, (from, to) => lines.horizontal(top, from, to))] : []),
        ...(bottom < height ? [side(left, right, width, (from, to) => lines.horizontal(bottom, from, to))] : []),
    ];
}
