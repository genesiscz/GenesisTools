import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import type { FrameNumbers } from "../signals/picture-track";
import type { ScreenZone } from "../signals/types";

/**
 * A text that a game shows for three seconds needs a look every two. The reader of macOS takes 90 ms for the two zones
 * of one picture and 10 ms when the zones of eight pictures lie side by side on one sheet, so that is how it gets them.
 */
const SHEET_POINTS = 1000;
/** Black between two cuttings, so that no line reaches from one into the next. */
const GAP = 8;

const sizeSchema = z.object({ streams: z.array(z.object({ width: z.number(), height: z.number() })).min(1) });
const even = (value: number) => Math.max(2, 2 * Math.round(value / 2));

interface Cutting {
    id: string;
    x: number;
    y: number;
    width: number;
    height: number;
    /** Where it starts in a cell of the sheet. */
    top: number;
}

/** Where everything lies on a sheet: the zones of one moment under each other in a cell, the moments in rows. */
export class SheetLayout {
    readonly cuttings: readonly Cutting[];
    readonly cell: { width: number; height: number };
    readonly columns: number;
    readonly rows: number;

    constructor(
        zones: readonly ScreenZone[],
        picture: { width: number; height: number },
        readonly everySec: number
    ) {
        let top = 0;
        this.cuttings = zones.map(({ id, box }) => {
            const cutting = {
                id,
                x: even(box.x * picture.width),
                y: even(box.y * picture.height),
                width: even(box.width * picture.width),
                height: even(box.height * picture.height),
                top,
            };
            top += cutting.height + GAP;
            return cutting;
        });
        this.cell = { width: Math.max(...this.cuttings.map(({ width }) => width)) + GAP, height: top };
        this.columns = Math.max(1, Math.round(SHEET_POINTS / this.cell.width));
        this.rows = Math.max(1, Math.round(SHEET_POINTS / this.cell.height));
    }

    get cells(): ScreenZone[] {
        const { columns, rows } = this;
        return Array.from({ length: columns * rows }, (_, i) => ({
            id: String(i),
            box: {
                x: (i % columns) / columns,
                y: Math.floor(i / columns) / rows,
                width: 1 / columns,
                height: 1 / rows,
            },
            reads: "text",
        }));
    }

    /** The filter of ffmpeg that makes the sheets, each at the time of its first moment. */
    get filter(): string {
        const names = this.cuttings.map((_, i) => `[z${i}]`);
        const cut = this.cuttings.map(
            ({ x, y, width, height }, i) =>
                `${names[i]}crop=${width}:${height}:${x}:${y},pad=${this.cell.width}:${height + GAP}[c${i}]`
        );
        const all = this.cuttings.map((_, i) => `[c${i}]`).join("");
        const stack = this.cuttings.length > 1 ? `${all}vstack=inputs=${this.cuttings.length},` : all;
        return [
            `fps=1/${this.everySec}:start_time=0,split=${this.cuttings.length}${names.join("")}`,
            ...cut,
            `${stack}tile=${this.columns}x${this.rows}`,
        ].join(";");
    }

    /** What stood in each zone at each moment, from the lines that were read on the sheets. */
    readings(sheets: readonly Pick<FrameNumbers, "atSec" | "words">[], lengthSec: number): FrameNumbers[] {
        const { columns, rows, cell, cuttings, everySec } = this;
        const moments = columns * rows;
        const byNumber = new Map(
            sheets.map(({ atSec, words }) => [Math.round(atSec / (moments * everySec)), words ?? []])
        );
        const readings: FrameNumbers[] = [];

        for (let moment = 0; moment * everySec < lengthSec; moment++) {
            const words = byNumber.get(Math.floor(moment / moments));

            if (!words) {
                continue;
            }

            const place = moment % moments;
            const zones: Record<string, string[]> = Object.fromEntries(cuttings.map(({ id }) => [id, []]));

            for (const { text, box } of words) {
                const x = (box.x + box.width / 2) * columns;
                const y = (box.y + box.height / 2) * rows;

                if (Math.floor(y) * columns + Math.floor(x) !== place) {
                    continue;
                }

                const inCell = (y - Math.floor(y)) * cell.height;
                const zone = cuttings.find(({ top, height }) => inCell >= top && inCell < top + height + GAP);
                zones[zone?.id ?? cuttings[0].id].push(text);
            }

            readings.push({ atSec: moment * everySec, movesOnly: true, faces: [], zones });
        }

        return readings;
    }
}

export interface TextSheets {
    movie: string;
    /** The places of the moments on a sheet, for a reader that has to look at them one by one. */
    cells: readonly ScreenZone[];
    /** What stood in each zone, from the lines that were read on the sheets, by the time in the parts. */
    readings(sheets: readonly Pick<FrameNumbers, "atSec" | "words">[]): FrameNumbers[];
}

/** Neighbours on a sheet can be minutes apart in the recording. */
export function atTheirPlace(
    layout: SheetLayout,
    sheets: readonly Pick<FrameNumbers, "atSec" | "words">[],
    parts: ReadonlyArray<{ fromSec: number; durationSec: number }>
): FrameNumbers[] {
    const startSec = parts[0]?.fromSec ?? 0;
    const lengthSec = parts.reduce((sum, { durationSec }) => sum + durationSec, 0);
    let index = 0;
    let before = 0;
    return layout.readings(sheets, lengthSec).map((reading) => {
        while (index < parts.length - 1 && reading.atSec >= before + parts[index].durationSec) {
            before += parts[index].durationSec;
            index++;
        }

        return { ...reading, atSec: parts[index].fromSec - startSec + reading.atSec - before };
    });
}

/** Cuts the zones out of the key frames. The sites have one every two seconds, and only those are decoded. */
export async function makeTextSheets({
    input,
    parts,
    dir,
    zones,
    everySec,
    threads,
    signal,
}: {
    /** How ffmpeg opens it: the parts one behind the other, also where the recording has something in between. */
    input: readonly string[];
    /** Where each of the parts belongs. */
    parts: ReadonlyArray<{ fromSec: number; durationSec: number }>;
    dir: string;
    zones: readonly ScreenZone[];
    everySec: number;
    threads: number;
    signal?: AbortSignal;
}): Promise<TextSheets> {
    const probe = ["-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json"];
    const raw = await runVideoCommand({ command: ["ffprobe", "-v", "error", ...probe, ...input], signal });
    const layout = new SheetLayout(zones, sizeSchema.parse(SafeJSON.parse(raw, { strict: true })).streams[0], everySec);
    const movie = join(dir, "sheets.mov");
    const decode = ["-nostdin", "-y", "-threads", String(threads), "-skip_frame", "nokey"];
    await runVideoCommand({
        command: [
            ...["ffmpeg", "-v", "error", ...decode, ...input, "-an", "-filter_complex", layout.filter],
            ...["-fps_mode", "passthrough", "-c:v", "mjpeg", "-q:v", "3", movie],
        ],
        signal,
        timeoutMs: 20 * 60_000,
    });
    return { movie, cells: layout.cells, readings: (sheets) => atTheirPlace(layout, sheets, parts) };
}
