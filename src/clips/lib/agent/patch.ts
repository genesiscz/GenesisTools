import { clipOutputUs, type EditProject } from "@genesiscz/utils/recording-editor/project";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import type { PlayedRange } from "./clock";
import { differenceOf } from "./diff";

/** A stretch of the new result: taken from the proof of the old edit, or drawn anew. */
export interface Segment extends PlayedRange {
    from: "old" | "new";
}

/** Between two new stretches this much of the old one is drawn too, because each start of the app costs more. */
const JOIN_SEC = 2;
/** From this share of the result on, drawing all of it is as cheap. */
const MOST_NEW = 0.6;
const SHORTEST_US = 20_000;

const seconds = (us: number) => us / 1e6;

/** The pieces of one played clip, cut where the old edit or a change begins or ends. */
function piecesOf(
    piece: EditProject["clips"][number],
    edges: readonly number[]
): Array<{ fromUs: number; toUs: number }> {
    const inside = edges.filter((edge) => edge > piece.fromUs + SHORTEST_US && edge < piece.toUs - SHORTEST_US);
    const all = [...new Set([piece.fromUs, ...inside, piece.toUs])].sort((a, b) => a - b);
    return all.slice(1).map((toUs, index) => ({ fromUs: all[index], toUs }));
}

const share = (segments: readonly Segment[]) => {
    const length = (list: readonly Segment[]) => list.reduce((sum, item) => sum + item.toSec - item.fromSec, 0);
    return length(segments.filter((item) => item.from === "new")) / Math.max(0.01, length(segments));
};

/** Neighbours that go on in the same proof become one; short old stretches between two new ones are drawn too. */
function joined(segments: readonly Segment[], newAt: readonly number[]): Segment[] {
    const result: Segment[] = [];
    const places: number[] = [];

    for (const [index, segment] of segments.entries()) {
        const last = result.at(-1);
        const goesOn = last && last.from === segment.from && Math.abs(last.toSec - segment.fromSec) < 0.002;

        if (last && goesOn) {
            last.toSec = segment.toSec;
        } else {
            result.push({ ...segment });
            places.push(newAt[index]);
        }
    }

    for (const [index, segment] of result.entries()) {
        const length = segment.toSec - segment.fromSec;
        const between = result[index - 1]?.from === "new" && result[index + 1]?.from === "new";

        if (segment.from === "old" && between && length < JOIN_SEC) {
            const fromSec = places[index];
            return joined(
                result.map((item, at) => (at === index ? { from: "new", fromSec, toSec: fromSec + length } : item)),
                places
            );
        }
    }

    return result;
}

/**
 * How the result of an edit can be put together from a proof of an earlier state: every stretch that plays the same
 * seconds of the clip with the same things in it is there already. Null: drawing all of it anew is better.
 */
export function patchPlan(before: EditProject, after: EditProject): Segment[] | null {
    const { spans, everywhere } = differenceOf(before, after);

    if (everywhere) {
        return null;
    }

    const edges = [
        ...before.clips.flatMap((clip) => [clip.fromUs, clip.toUs]),
        ...spans.flatMap((span) => [span.fromSec * 1e6, span.toSec * 1e6]),
    ].map(Math.round);
    const segments: Segment[] = [];
    const newAt: number[] = [];
    let outUs = 0;

    for (const piece of after.clips) {
        for (const { fromUs, toUs } of piecesOf(piece, edges)) {
            const atUs = outUs + (fromUs - piece.fromUs) / piece.speed;
            const lengthUs = (toUs - fromUs) / piece.speed;
            const isChanged = spans.some((span) => span.fromSec * 1e6 < toUs - 1 && span.toSec * 1e6 > fromUs + 1);
            const at = isChanged ? null : playedBefore(before, { fromUs, toUs, speed: piece.speed });
            const start = at ?? atUs;
            newAt.push(seconds(atUs));
            segments.push({
                from: at === null ? "new" : "old",
                fromSec: seconds(start),
                toSec: seconds(start + lengthUs),
            });
        }

        outUs += clipOutputUs(piece);
    }

    const plan = joined(segments, newAt);
    const fresh = plan.filter((item) => item.from === "new");
    return fresh.length > 1 || share(plan) > MOST_NEW ? null : plan;
}

/** Where the old result plays a stretch of the clip at the same speed, in microseconds, or null. */
function playedBefore(edit: EditProject, part: { fromUs: number; toUs: number; speed: number }): number | null {
    let outUs = 0;

    for (const clip of edit.clips) {
        if (clip.speed === part.speed && clip.fromUs <= part.fromUs + 1 && clip.toUs >= part.toUs - 1) {
            return outUs + (part.fromUs - clip.fromUs) / clip.speed;
        }

        outUs += clipOutputUs(clip);
    }

    return null;
}

/** Puts the stretches one after the other into one small movie. */
export async function joinSegments({
    segments,
    old,
    fresh,
    hasSound,
    output,
    signal,
}: {
    segments: readonly Segment[];
    old: string;
    /** The proof of the new stretch, and the second of the result where it begins. */
    fresh: { movie: string; startSec: number } | null;
    hasSound: boolean;
    output: string;
    signal?: AbortSignal;
}): Promise<void> {
    const parts = segments.map((segment, index) => {
        const input = segment.from === "old" ? 0 : 1;
        const shift = segment.from === "old" ? 0 : (fresh?.startSec ?? 0);
        const range = `start=${(segment.fromSec - shift).toFixed(4)}:end=${(segment.toSec - shift).toFixed(4)}`;
        return [
            `[${input}:v]trim=${range},setpts=PTS-STARTPTS,fps=30[v${index}]`,
            ...(hasSound ? [`[${input}:a]atrim=${range},asetpts=PTS-STARTPTS[a${index}]`] : []),
        ];
    });
    const names = segments.map((_, index) => `[v${index}]${hasSound ? `[a${index}]` : ""}`).join("");
    const graph = [
        ...parts.flat(),
        `${names}concat=n=${segments.length}:v=1:a=${hasSound ? 1 : 0}[v]${hasSound ? "[a]" : ""}`,
    ].join(";");
    await runVideoCommand({
        command: [
            ..."ffmpeg -v error -nostdin -y -i".split(" "),
            old,
            ...(fresh ? ["-i", fresh.movie] : []),
            ...["-filter_complex", graph, "-map", "[v]", ...(hasSound ? ["-map", "[a]"] : [])],
            ..."-c:v libx264 -preset veryfast -crf 20 -pix_fmt yuv420p -c:a aac -movflags +faststart".split(" "),
            output,
        ],
        signal,
        timeoutMs: 5 * 60_000,
    });
}
