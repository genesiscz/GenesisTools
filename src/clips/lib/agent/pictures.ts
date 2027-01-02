import { writeFileSync } from "node:fs";
import { loadCanvas } from "@genesiscz/utils/image/canvas";
import { canvasFont } from "@genesiscz/utils/image/canvas-fonts";
import type { Canvas } from "@napi-rs/canvas";

/** One picture of a strip with what stands under it. */
export interface StripCell {
    picture: Buffer;
    /** The second under it, large: "12.4 s". */
    label: string;
    /** Small lines below: what is said, which effects are on. */
    lines: readonly string[];
}

/** The same moments in one more version: the result and the source, or before and after. */
export interface StripRow {
    name: string;
    cells: readonly StripCell[];
}

const WIDTH = 1200;
const MARGIN = 10;
const GAP = 8;
const TILE_MAX = 230;
/** Readable for a person and for a model; below this a picture says nothing. */
const TILE_MIN = 140;
const MOST_COLUMNS = Math.floor((WIDTH - 2 * MARGIN + GAP) / (TILE_MIN + GAP));
const LABEL_PX = 15;
const LINE_PX = 13;
const LINE_HEIGHT = 16;
const MOST_LINES = 4;
const MAX_BYTES = 200_000;
const LOWEST_QUALITY = 40;
const COLORS = { back: "#141416", label: "#ffd166", line: "#d8d8dc", name: "#0b0b0c", chip: "#ffd166" };

export const columnsFor = (count: number) =>
    count <= MOST_COLUMNS ? count : Math.min(MOST_COLUMNS, Math.ceil(count / 2));

interface Pen {
    measureText(text: string): { width: number };
}

/** Text in at most `most` lines of a width; what does not fit ends in "…". */
export function wrapped(pen: Pen, text: string, width: number, most: number): string[] {
    const lines: string[] = [];
    const fits = (value: string) => pen.measureText(value).width <= width;

    for (const word of text.split(/\s+/u).filter(Boolean)) {
        const last = lines.at(-1);

        if (last !== undefined && fits(`${last} ${word}`)) {
            lines[lines.length - 1] = `${last} ${word}`;
        } else {
            lines.push(word);
        }
    }

    const shown = lines.slice(0, most);

    if (lines.length > most && most > 0) {
        shown[most - 1] = `${shown[most - 1]} …`;
    }

    return shown.map((line) => {
        let cut = line;

        while (cut.length > 2 && !fits(cut)) {
            cut = `${cut.replace(/ ?…$/u, "").slice(0, -1)}…`;
        }

        return cut;
    });
}

/** Writes a JPEG under 200 KB: the quality goes down until it fits. */
export function saveJpeg(canvas: Canvas, path: string): number {
    let quality = 84;
    let data = canvas.toBuffer("image/jpeg", quality);

    while (data.length > MAX_BYTES && quality > LOWEST_QUALITY) {
        quality -= 8;
        data = canvas.toBuffer("image/jpeg", quality);
    }

    writeFileSync(path, data);
    return data.length;
}

export interface SavedPicture {
    path: string;
    width: number;
    height: number;
}

/** Pictures side by side with their seconds and words under them; each row of `rows` shows the same moments. */
export async function saveStrip(
    rows: readonly StripRow[],
    path: string,
    { mostColumns = Number.POSITIVE_INFINITY }: { mostColumns?: number } = {}
): Promise<SavedPicture> {
    const { createCanvas, loadImage } = await loadCanvas();
    const count = rows[0]?.cells.length ?? 0;
    const columns = Math.min(columnsFor(count), mostColumns);
    const tile = Math.min(TILE_MAX, Math.floor((WIDTH - 2 * MARGIN + GAP) / columns) - GAP);
    const width = 2 * MARGIN + columns * (tile + GAP) - GAP;
    const measure = createCanvas(8, 8).getContext("2d");
    measure.font = canvasFont({ sizePx: LINE_PX });
    const drawn = await Promise.all(
        rows.map(async (row) => ({
            name: row.name,
            cells: await Promise.all(
                row.cells.map(async (cell) => {
                    const image = await loadImage(cell.picture);
                    const lines = cell.lines.flatMap((line) => wrapped(measure, line, tile, 3)).slice(0, MOST_LINES);
                    return { image, label: cell.label, lines, height: Math.round((image.height * tile) / image.width) };
                })
            ),
        }))
    );
    const bands = Array.from({ length: Math.ceil(count / columns) }, (_, band) =>
        drawn.map((row) => {
            const cells = row.cells.slice(band * columns, (band + 1) * columns);
            const picture = Math.max(...cells.map((cell) => cell.height));
            const text = Math.max(
                ...cells.map((cell) => (cell.label ? LABEL_PX + 7 : 0) + cell.lines.length * LINE_HEIGHT)
            );
            return { name: row.name, cells, picture, height: picture + text + GAP };
        })
    ).flat();
    const height = 2 * MARGIN + bands.reduce((sum, band) => sum + band.height, 0) - GAP;
    const canvas = createCanvas(width, height);
    const pen = canvas.getContext("2d");
    pen.fillStyle = COLORS.back;
    pen.fillRect(0, 0, width, height);
    pen.textBaseline = "top";
    let y = MARGIN;

    for (const band of bands) {
        for (const [index, cell] of band.cells.entries()) {
            const x = MARGIN + index * (tile + GAP);
            pen.drawImage(cell.image, x, y, tile, cell.height);
            let textY = y + band.picture + 4;

            if (cell.label) {
                pen.font = canvasFont({ sizePx: LABEL_PX, weight: 700 });
                pen.fillStyle = COLORS.label;
                pen.fillText(cell.label, x, textY, tile);
                textY += LABEL_PX + 3;
            }

            pen.font = canvasFont({ sizePx: LINE_PX });
            pen.fillStyle = COLORS.line;

            for (const line of cell.lines) {
                pen.fillText(line, x, textY, tile);
                textY += LINE_HEIGHT;
            }
        }

        if (rows.length > 1) {
            pen.font = canvasFont({ sizePx: LINE_PX, weight: 700 });
            const chip = pen.measureText(band.name).width + 12;
            pen.fillStyle = COLORS.chip;
            pen.fillRect(MARGIN, y, chip, LINE_PX + 9);
            pen.fillStyle = COLORS.name;
            pen.fillText(band.name, MARGIN + 6, y + 4);
        }

        y += band.height;
    }

    saveJpeg(canvas, path);
    return { path, width, height };
}

export interface Mark {
    box: { x: number; y: number; width: number; height: number };
    color?: string;
}

/** One picture as a JPEG, with boxes drawn around what a finding is about. */
export async function savePicture(picture: Buffer, path: string, marks: readonly Mark[] = []): Promise<SavedPicture> {
    const { createCanvas, loadImage } = await loadCanvas();
    const image = await loadImage(picture);
    const canvas = createCanvas(image.width, image.height);
    const pen = canvas.getContext("2d");
    pen.drawImage(image, 0, 0);
    pen.lineWidth = Math.max(2, image.width / 180);

    for (const { box, color = "#ff3b30" } of marks) {
        pen.strokeStyle = color;
        pen.strokeRect(box.x * image.width, box.y * image.height, box.width * image.width, box.height * image.height);
    }

    saveJpeg(canvas, path);
    return { path, width: image.width, height: image.height };
}
