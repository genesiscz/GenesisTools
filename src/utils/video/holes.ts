import { resolve } from "node:path";
import { formatTimecode } from "@genesiscz/utils/format";
import { runVideoCommand } from "./process";

/** A stretch of a movie without a picture or without sound, although the movie goes on. */
export interface MediaHole {
    kind: "picture" | "sound";
    fromSec: number;
    toSec: number;
}

/** Shorter gaps are a dropped frame or the padding of the sound, which nobody sees or hears. */
const HOLE_SEC = 0.3;
/** Picture and sound of a whole file may end this far from each other and from the length its playlist names. */
const END_SEC = 1;
/** How many packets tell the usual step from one to the next. */
const STEP_SAMPLE = 500;

class Track {
    private readonly steps: number[] = [];
    private readonly gaps: Array<{ fromSec: number; toSec: number }> = [];
    private last: number | null = null;
    first = Number.POSITIVE_INFINITY;
    end = Number.NEGATIVE_INFINITY;

    constructor(readonly kind: MediaHole["kind"]) {}

    /** `dts` rises from packet to packet, while the shown time jumps back and forth between frames. */
    add(dts: number, pts: number): void {
        this.first = Math.min(this.first, pts);
        this.end = Math.max(this.end, pts);

        if (this.last !== null) {
            const step = dts - this.last;

            if (this.steps.length < STEP_SAMPLE) {
                this.steps.push(step);
            }

            if (step > HOLE_SEC) {
                this.gaps.push({ fromSec: this.last, toSec: dts });
            }
        }

        this.last = dts;
    }

    /** The holes, counted from the start of the movie. */
    holes(startSec: number, endSec: number): MediaHole[] {
        const step = this.steps.toSorted((a, b) => a - b)[Math.floor(this.steps.length / 2)] ?? 0;
        const inside = this.gaps
            // Nothing before the start of the movie is seen, so a hole begins there at the earliest.
            .map(({ fromSec, toSec }) => ({ fromSec: Math.max(fromSec + step, startSec), toSec }))
            .filter(({ fromSec, toSec }) => toSec - fromSec > HOLE_SEC);
        const before = this.first - startSec > END_SEC ? [{ fromSec: startSec, toSec: this.first }] : [];
        const after = endSec - this.end - step > END_SEC ? [{ fromSec: this.end + step, toSec: endSec }] : [];
        return [...before, ...inside, ...after].map(({ fromSec, toSec }) => ({
            kind: this.kind,
            fromSec: Math.round((fromSec - startSec) * 100) / 100,
            toSec: Math.round((toSec - startSec) * 100) / 100,
        }));
    }
}

/**
 * Where the picture or the sound of a movie is missing. It reads the time of every packet, because the length in the
 * header stays right when a part in the middle was never written. `lengthSec` is how long the movie has to be, when
 * something other than the file knows it. A movie that keeps a still picture as one long frame has holes too.
 */
export async function holesOf(
    path: string,
    { lengthSec = 0, signal }: { lengthSec?: number; signal?: AbortSignal } = {}
): Promise<MediaHole[]> {
    const tracks = new Map<string, Track>();
    const decoder = new TextDecoder();
    let rest = "";
    const read = (line: string) => {
        const [type, pts, dts] = line.split(",");
        const shown = Number.parseFloat(pts);

        if (Number.isNaN(shown) || (type !== "video" && type !== "audio")) {
            return;
        }

        const kind = type === "video" ? "picture" : "sound";
        const track = tracks.get(kind) ?? new Track(kind);
        tracks.set(kind, track);
        const decoded = Number.parseFloat(dts);
        track.add(Number.isNaN(decoded) ? shown : decoded, shown);
    };

    // One of each kind: a second sound track or a cover picture has gaps of its own.
    for (const stream of ["v:0", "a:0"]) {
        await runVideoCommand({
            command: [
                "ffprobe",
                "-v",
                "error",
                "-select_streams",
                stream,
                "-show_entries",
                "packet=codec_type,pts_time,dts_time",
                "-of",
                "csv=p=0",
                resolve(path),
            ],
            signal,
            timeoutMs: 30 * 60_000,
            onStdout: (chunk) => {
                const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
                rest = lines.pop() ?? "";
                lines.forEach(read);
            },
        });
        read(rest);
        rest = "";
    }

    const all = [...tracks.values()];

    if (all.length === 0) {
        throw new Error(`${path} holds neither a picture nor sound`);
    }

    // A cut keeps the frames before its start with a time below zero, and nobody sees them. An MP4 whose first frame
    // comes later is black until then, while the clock of a transport stream starts anywhere.
    const first = Math.max(0, Math.min(...all.map((track) => track.first)));
    const start = /\.m?ts$/i.test(path) ? first : 0;
    const end = Math.max(start + lengthSec, ...all.map((track) => track.end));
    return all.flatMap((track) => track.holes(start, end)).sort((a, b) => a.fromSec - b.fromSec);
}

/** When the first picture of a movie shows. Until then an MP4 is black. */
export async function firstPictureSec(path: string, { signal }: { signal?: AbortSignal } = {}): Promise<number> {
    let text = "";
    const decoder = new TextDecoder();
    await runVideoCommand({
        command: [
            ...["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=start_time"],
            ...["-of", "csv=p=0", resolve(path)],
        ],
        signal,
        timeoutMs: 60_000,
        onStdout: (chunk) => {
            text += decoder.decode(chunk, { stream: true });
        },
    });
    return Number.parseFloat(text) || 0;
}

/** Seconds of the movie that miss the picture, the sound or both. */
export function missingSec(holes: readonly MediaHole[]): number {
    let covered = Number.NEGATIVE_INFINITY;
    let sum = 0;

    for (const { fromSec, toSec } of holes.toSorted((a, b) => a.fromSec - b.fromSec)) {
        sum += Math.max(0, toSec - Math.max(fromSec, covered));
        covered = Math.max(covered, toSec);
    }

    return Math.round(sum * 10) / 10;
}

/** The holes one after the other. One of the picture and one of the sound at the same time are one place. */
export function holePlaces(holes: readonly MediaHole[]): MediaHole[] {
    const sorted = holes.toSorted((a, b) => a.fromSec - b.fromSec);
    return sorted.filter((hole, i) => !sorted.slice(0, i).some((other) => other.toSec > hole.fromSec));
}

/** "6.0 s are missing in 3 places, the first at 0:10". */
export function sayHoles(holes: readonly MediaHole[]): string {
    const places = holePlaces(holes);
    const where = formatTimecode(places[0]?.fromSec ?? 0);
    return `${missingSec(holes).toFixed(1)} s are missing ${places.length === 1 ? `at ${where}` : `in ${places.length} places, the first at ${where}`}`;
}
