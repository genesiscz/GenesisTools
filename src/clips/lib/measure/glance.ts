import { runVideoCommand } from "@genesiscz/utils/video/process";
import { STEP_SEC, type Track, type ZoneColumn } from "../signals/tracks";
import type { ScreenZone } from "../signals/types";

const WIDTH = 64;
const HEIGHT = 36;
const FPS = 10;
const LIGHT = WIDTH * HEIGHT;
const TINT = LIGHT / 4;
const FRAME = LIGHT + 2 * TINT;
const PER_STEP = Math.round(STEP_SEC * FPS);
/** A film cut changes the whole picture by this many grey levels at once, and by this much more than the frames before. */
const CUT = { levels: 14, times: 4 };

interface Area {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

const WHOLE: Area = { left: 0, top: 0, right: WIDTH, bottom: HEIGHT };

function areaOf({ box }: ScreenZone): Area {
    const left = Math.min(WIDTH - 2, Math.floor(box.x * WIDTH));
    const top = Math.min(HEIGHT - 2, Math.floor(box.y * HEIGHT));
    return {
        left,
        top,
        right: Math.min(WIDTH, Math.max(left + 2, Math.ceil((box.x + box.width) * WIDTH))),
        bottom: Math.min(HEIGHT, Math.max(top + 2, Math.ceil((box.y + box.height) * HEIGHT))),
    };
}

const round = (value: number, steps: number) => Math.round(value * steps) / steps;

/** Light and colour of an area of one small frame (yuv420p). */
export function lookOf(frame: Uint8Array, { left, top, right, bottom }: Area): Record<ZoneColumn, number> {
    let sum = 0;
    let dark = 0;
    let white = 0;

    for (let y = top; y < bottom; y++) {
        for (let x = left; x < right; x++) {
            const point = frame[y * WIDTH + x];
            sum += point;
            dark += point < 24 ? 1 : 0;
            white += point > 228 ? 1 : 0;
        }
    }

    const half = WIDTH / 2;
    let colour = 0;
    let tints = 0;

    for (let y = top >> 1; y < (bottom + 1) >> 1; y++) {
        for (let x = left >> 1; x < (right + 1) >> 1; x++) {
            const at = LIGHT + y * half + x;
            colour += Math.hypot(frame[at] - 128, frame[at + TINT] - 128);
            tints++;
        }
    }

    const count = (right - left) * (bottom - top);
    return {
        light: round(sum / count, 10),
        dark: round(dark / count, 1000),
        white: round(white / count, 1000),
        color: round(colour / Math.max(1, tints), 10),
    };
}

function changeOf(a: Uint8Array, b: Uint8Array): number {
    let sum = 0;

    for (let i = 0; i < LIGHT; i++) {
        sum += Math.abs(a[i] - b[i]);
    }

    return sum / LIGHT;
}

const LOOKS = ["light", "dark", "white", "color"] as const;

/** Turns small frames, ten a second, into one value per half second and column. */
export class Glance {
    private readonly columns: Map<string, number[]>;
    private readonly areas: Array<{ prefix: string; area: Area }>;
    private last: Uint8Array | null = null;
    private lastStep: Uint8Array | null = null;
    private usualChange = 2;
    private cuts = 0;
    private count = 0;

    constructor(zones: readonly ScreenZone[]) {
        this.areas = [
            { prefix: "", area: WHOLE },
            ...zones.map((zone) => ({ prefix: `zone.${zone.id}.`, area: areaOf(zone) })),
        ];
        const names = [...this.areas.flatMap(({ prefix }) => LOOKS.map((look) => prefix + look)), "change", "cuts"];
        this.columns = new Map(names.map((name) => [name, []]));
    }

    add(frame: Uint8Array): void {
        const change = this.last ? changeOf(frame, this.last) : 0;

        if (this.last && change > CUT.levels && change > CUT.times * this.usualChange) {
            this.cuts++;
        } else {
            this.usualChange = 0.9 * this.usualChange + 0.1 * Math.max(0.5, change);
        }

        this.last = frame;
        this.count++;

        if (this.count % PER_STEP === 0) {
            this.close(frame);
        }
    }

    private close(frame: Uint8Array): void {
        for (const { prefix, area } of this.areas) {
            const look = lookOf(frame, area);

            for (const name of LOOKS) {
                this.columns.get(prefix + name)?.push(look[name]);
            }
        }

        this.columns.get("change")?.push(this.lastStep ? round(changeOf(frame, this.lastStep), 10) : 0);
        this.columns.get("cuts")?.push(this.cuts);
        this.lastStep = frame;
        this.cuts = 0;
    }

    tracks(): Track[] {
        return [...this.columns].map(([name, values]) => ({ name, fromSec: 0, stepSec: STEP_SEC, values }));
    }
}

/** One quick look at the smallest picture of a part of a recording. It needs no app and no model. */
export async function glanceAt({
    input,
    zones,
    threads,
    signal,
}: {
    /** How ffmpeg opens it. */
    input: readonly string[];
    zones: readonly ScreenZone[];
    threads: number;
    signal?: AbortSignal;
}): Promise<Track[]> {
    const glance = new Glance(zones);
    let rest = new Uint8Array(0);
    await runVideoCommand({
        command: [
            "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            "-threads",
            String(threads),
            ...input,
            "-an",
            "-vf",
            `fps=${FPS},scale=${WIDTH}:${HEIGHT}:flags=area`,
            "-pix_fmt",
            "yuv420p",
            "-f",
            "rawvideo",
            "-",
        ],
        signal,
        timeoutMs: 20 * 60_000,
        onStdout: (chunk) => {
            const bytes = new Uint8Array(rest.length + chunk.length);
            bytes.set(rest);
            bytes.set(chunk, rest.length);
            let at = 0;

            for (; at + FRAME <= bytes.length; at += FRAME) {
                glance.add(bytes.subarray(at, at + FRAME));
            }

            rest = bytes.slice(at);
        },
    });
    return glance.tracks();
}
