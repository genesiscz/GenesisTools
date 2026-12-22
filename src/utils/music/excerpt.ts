import { Curve } from "./dsp";
import type { Lane, Score, ScorePart } from "./types";

function cutLane(lane: Lane, from: number, to: number): Lane {
    const curve = new Curve(lane.points, lane.hold);
    const inside = lane.points.filter(([at]) => at > from && at <= to);
    const opening: [number, number] = [0, curve.at(from)];
    const closing: [number, number] = [to - from, curve.at(to)];
    return {
        ...lane,
        points: [opening, ...inside.map(([at, value]): [number, number] => [at - from, value]), closing],
    };
}

/** A singer takes one word per note, so the first note that is kept keeps the word it has in the whole song. */
function cutWords(part: ScorePart, from: number): ScorePart["source"] {
    if (part.source.kind !== "singer") {
        return part.source;
    }

    const { words } = part.source;
    const skipped = part.notes.filter((note) => note.at < from - 1e-6).length % words.length;
    return { ...part.source, words: [...words.slice(skipped), ...words.slice(0, skipped)] };
}

/**
 * A passage of a score as a score of its own, so that a mix can be judged without a render of the whole song. Notes
 * that start before the passage are left out. The levels that `trim` sets come from the passage alone.
 */
export function excerpt(score: Score, options: { from: number; to: number }): Score {
    const { from } = options;
    const to = Math.min(options.to, score.seconds);

    if (!(from >= 0 && to > from)) {
        throw new Error(
            `A passage must start before it ends and inside the ${score.seconds.toFixed(1)} s of the score`
        );
    }

    const lanes = (list?: Lane[]) => list?.map((lane) => cutLane(lane, from, to));
    return {
        ...score,
        seconds: to - from,
        end: Math.min(to - from, Math.max(0.001, score.end - from)),
        parts: score.parts.map((part) => ({
            ...part,
            source: cutWords(part, from),
            lanes: lanes(part.lanes),
            notes: part.notes
                .filter((note) => note.at >= from - 1e-6 && note.at < to - 0.001)
                .map((note) => ({
                    ...note,
                    at: Math.max(0, note.at - from),
                    duration: Math.min(note.duration, to - Math.max(note.at, from)),
                })),
        })),
        buses: score.buses?.map((bus) => ({ ...bus, lanes: lanes(bus.lanes) })),
    };
}
