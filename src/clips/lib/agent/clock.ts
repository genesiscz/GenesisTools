import {
    clipOutputUs,
    type EditProject,
    outputDurationUs,
    outputSpansOf,
    sourceTimeOf,
} from "@genesiscz/utils/recording-editor/project";

/**
 * Two clocks. The clip's second counts in the movie as it was cut from the stream; it never moves, and effects, words and
 * edit operations use it. The result's second counts in what plays after cuts, speed changes and replays.
 */
export const CLOCKS = ["clip", "result"] as const;
export type Clock = (typeof CLOCKS)[number];

export interface AskedRange {
    from?: number;
    to?: number;
    clock?: Clock;
}

export interface PlayedRange {
    fromSec: number;
    toSec: number;
}

const round = (value: number) => Math.round(value * 100) / 100;

export const lengthOf = (project: EditProject) => outputDurationUs(project) / 1e6;

/** Every stretch of the result that shows a part of the clip, in the order in which they play: a replay is one more. */
export function playingsOf(project: EditProject, fromSec: number, toSec: number): PlayedRange[] {
    const joined: Array<{ fromUs: number; toUs: number }> = [];

    for (const span of outputSpansOf(project, fromSec * 1e6, toSec * 1e6)) {
        const last = joined.at(-1);

        if (last && span.fromUs - last.toUs < 1000) {
            last.toUs = span.toUs;
        } else {
            joined.push({ ...span });
        }
    }

    return joined.map((span) => ({ fromSec: span.fromUs / 1e6, toSec: span.toUs / 1e6 }));
}

/** How many seconds these stretches cover together; where two overlap, the time counts once. */
export function coveredSec(ranges: readonly PlayedRange[]): number {
    let end = -Infinity;
    let sum = 0;

    for (const { fromSec, toSec } of [...ranges].sort((a, b) => a.fromSec - b.fromSec)) {
        sum += Math.max(0, toSec - Math.max(fromSec, end));
        end = Math.max(end, toSec);
    }

    return sum;
}

/** What plays of a part of the clip. A replay plays a second twice, and the longest stretch is the one that is meant. */
function playedOf(project: EditProject, fromSec: number, toSec: number): PlayedRange | undefined {
    const [longest] = playingsOf(project, fromSec, toSec).sort((a, b) => b.toSec - b.fromSec - (a.toSec - a.fromSec));
    return longest;
}

/** The pieces of the cut, each with the seconds of the result in which it plays. */
export function piecesOf(project: EditProject): Array<PlayedRange & { piece: EditProject["clips"][number] }> {
    let atUs = 0;
    return project.clips.map((piece) => {
        const fromUs = atUs;
        atUs += clipOutputUs(piece);
        return { piece, fromSec: fromUs / 1e6, toSec: atUs / 1e6 };
    });
}

/** So slow that a frame stands still. */
export const STILL_SPEED = 0.1;

/** The asked part as seconds of the result. Throws in words when nothing of it plays. */
export function playedRange(project: EditProject, { from, to, clock = "clip" }: AskedRange): PlayedRange {
    const length = lengthOf(project);

    if (from === undefined && to === undefined) {
        return { fromSec: 0, toSec: length };
    }

    const end = clock === "clip" ? project.source.durationUs / 1e6 : length;
    const fromSec = Math.max(0, from ?? 0);
    const toSec = Math.min(end, to ?? end);

    if (toSec <= fromSec) {
        throw new Error(
            `${fromSec} to ${to ?? end} s is empty: the ${clock === "clip" ? "clip" : "result"} runs from 0 to ${round(end)} s`
        );
    }

    if (clock === "result") {
        return { fromSec, toSec };
    }

    const played = playedOf(project, fromSec, toSec);

    if (!played) {
        throw new Error(
            `Nothing of ${fromSec} to ${toSec} s plays, because it is cut. The result keeps ${keptText(project)}`
        );
    }

    return played;
}

/** The second of the result where a second of the clip plays, or null where it is cut. */
export function playsAt(project: EditProject, clipSec: number): number | null {
    const played = playedOf(project, clipSec, clipSec + 0.04) ?? playedOf(project, clipSec - 0.04, clipSec);
    return played ? round(played.fromSec) : null;
}

export const clipSecondAt = (project: EditProject, resultSec: number) =>
    round(sourceTimeOf(project, resultSec * 1e6) / 1e6);

/** "0 to 12.5 s, 14 to 30 s (2x)" */
export function keptText(project: EditProject): string {
    return project.clips
        .filter((clip) => clipOutputUs(clip) > 0)
        .map((clip) => {
            const from = round(clip.fromUs / 1e6);

            if (clip.speed < STILL_SPEED) {
                return `${from} s stands still for ${round(clipOutputUs(clip) / 1e6)} s`;
            }

            return `${from} to ${round(clip.toUs / 1e6)} s${clip.speed === 1 ? "" : ` (${clip.speed}x)`}`;
        })
        .join(", ");
}

/** Evenly spread moments inside a part: the middle of each of its equal pieces. */
export function spread({ fromSec, toSec }: PlayedRange, count: number): number[] {
    const step = (toSec - fromSec) / count;
    return Array.from({ length: count }, (_, index) => round(fromSec + step * (index + 0.5)));
}
