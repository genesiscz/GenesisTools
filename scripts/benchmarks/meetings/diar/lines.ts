/**
 * Grouping quality on truth lines: which hypothesis group covers a line, and how well the groups keep the lines of
 * one person together and those of two people apart. The arithmetic moved here from `room-pairs.ts`, which imports
 * it back.
 */
import type { LineScore, SpeakerTurn } from "./types";

export interface Stretch {
    from: number;
    to: number;
}

export interface GroupedStretch extends Stretch {
    group: string;
}

export function unionLength(spans: Array<[number, number]>): number {
    let total = 0;
    let end = Number.NEGATIVE_INFINITY;
    for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
        if (to <= end) {
            continue;
        }

        total += to - Math.max(from, end);
        end = to;
    }

    return total;
}

/** The parts of a line in which the recorder wrote down words: its segments, cut at the ends of the line. */
export function saidWithin(
    line: { fromSec: number; toSec: number },
    segments: ReadonlyArray<{ startSec: number; endSec: number }>
): Stretch[] {
    return segments
        .map(({ startSec, endSec }) => ({ from: Math.max(line.fromSec, startSec), to: Math.min(line.toSec, endSec) }))
        .filter(({ from, to }) => to > from)
        .sort((a, b) => a.from - b.from);
}

/** The group covering more than half of the stretch (else null), and the length any group covers. */
export function coverOf(stretch: Stretch, turns: readonly GroupedStretch[]): { group: string | null; covered: number } {
    const length = stretch.to - stretch.from;
    const cover = new Map<string, number>();
    const covered: Array<[number, number]> = [];
    for (const turn of turns) {
        const from = Math.max(turn.from, stretch.from);
        const to = Math.min(turn.to, stretch.to);
        if (to > from) {
            cover.set(turn.group, (cover.get(turn.group) ?? 0) + to - from);
            covered.push([from, to]);
        }
    }

    const [best, size] = [...cover.entries()].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
    return { group: best && size > length / 2 ? best : null, covered: unionLength(covered) };
}

/**
 * The one line a clip was cut from: the line whose time holds at least `share` of the clip. A page built on an older
 * cut of the transcript numbers its lines another way, so its clip is found by time, never by the old number. A clip
 * that two lines share, or that no line holds, has no line.
 */
export function lineOfClip(
    spans: ReadonlyArray<{ index: number; fromSec: number; toSec: number }>,
    clip: { fromSec: number; toSec: number },
    share = 0.8
): number | undefined {
    const length = clip.toSec - clip.fromSec;
    if (!(length > 0)) {
        return undefined;
    }

    const held = spans.filter(
        (span) => Math.min(span.toSec, clip.toSec) - Math.max(span.fromSec, clip.fromSec) >= share * length
    );
    return held.length === 1 ? held[0]!.index : undefined;
}

/** Average-linkage agglomerative clustering on a similarity matrix, merging while the best link is >= cutoff. */
export function cluster(
    items: readonly number[],
    similarity: (a: number, b: number) => number,
    cutoff: number
): number[][] {
    let clusters = items.map((i) => [i]);
    for (;;) {
        let best = Number.NEGATIVE_INFINITY;
        let pick: [number, number] | undefined;
        for (let a = 0; a < clusters.length; a++) {
            for (let b = a + 1; b < clusters.length; b++) {
                let sum = 0;
                for (const i of clusters[a]!) {
                    for (const j of clusters[b]!) {
                        sum += similarity(i, j);
                    }
                }

                const mean = sum / (clusters[a]!.length * clusters[b]!.length);
                if (mean > best) {
                    best = mean;
                    pick = [a, b];
                }
            }
        }

        if (!pick || best < cutoff) {
            return clusters;
        }

        const [a, b] = pick;
        clusters = [...clusters.filter((_, k) => k !== a && k !== b), [...clusters[a]!, ...clusters[b]!]];
    }
}

export function pairwiseF1(items: readonly number[], clusterOf: Map<number, number>, personOf: (i: number) => string) {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    for (const [n, i] of items.entries()) {
        for (const j of items.slice(n + 1)) {
            const said = clusterOf.get(i) === clusterOf.get(j);
            const same = personOf(i) === personOf(j);
            if (said && same) {
                tp++;
            } else if (said) {
                fp++;
            } else if (same) {
                fn++;
            }
        }
    }

    const precision = tp + fp ? tp / (tp + fp) : null;
    const recall = tp + fn ? tp / (tp + fn) : null;
    const f1 =
        precision !== null && recall !== null && precision + recall
            ? (2 * precision * recall) / (precision + recall)
            : 0;
    return { tp, fp, fn, precision, recall, f1 };
}

export interface TruthSpan {
    person: string;
    fromSec: number;
    toSec: number;
    /** Where the recorder wrote down words of the line. Absent when it wrote none, or in an older `lines.json`. */
    said?: readonly Stretch[];
}

/**
 * What a line is scored on. `segments`: the time of its words, and the whole span only for a line without them. The
 * transcript has whole seconds and lets a line end where the next one starts, so a span also holds the pause after the
 * words, which no voice can cover. `span`: the whole line, the rule of every number before 2026-12-22.
 */
export const LINE_TIMES = ["segments", "span"] as const;
export type LineTime = (typeof LINE_TIMES)[number];

/** The group covering more than half of all the stretches together, else null. */
function groupOver(stretches: readonly Stretch[], turns: readonly GroupedStretch[]): string | null {
    const length = unionLength(stretches.map(({ from, to }) => [from, to]));
    const inside = stretches.flatMap((stretch) =>
        turns.flatMap((turn) => {
            const from = Math.max(turn.from, stretch.from);
            const to = Math.min(turn.to, stretch.to);
            return to > from ? [{ group: turn.group, span: [from, to] as [number, number] }] : [];
        })
    );
    const cover = [...Map.groupBy(inside, (part) => part.group)].map(([group, parts]) => ({
        group,
        size: unionLength(parts.map((part) => part.span)),
    }));
    return cover.find(({ size }) => size > length / 2)?.group ?? null;
}

/**
 * A line belongs to the hypothesis speaker that covers more than half of its time (`LineTime`); an uncovered line is a group of its own
 * in the pair count. `groups` counts the distinct hypothesis speakers the truth lines fall into. A precision or recall
 * without a pair to judge is 0.
 */
export function scoreLines(input: {
    meeting: string;
    truth: string;
    diarizer: string;
    lines: readonly TruthSpan[];
    turns: readonly SpeakerTurn[];
    time?: LineTime;
}): LineScore {
    const turns = input.turns.map((turn) => ({ from: turn.start, to: turn.end, group: turn.speaker }));
    const saidOf = (line: TruthSpan) => (input.time === "span" ? undefined : line.said);
    const groupOf = input.lines.map((line) => {
        const said = saidOf(line);
        return said ? groupOver(said, turns) : coverOf({ from: line.fromSec, to: line.toSec }, turns).group;
    });
    const names = new Map<string, number>();
    const clusterOf = new Map<number, number>();
    for (const [i, group] of groupOf.entries()) {
        const key = group ?? `alone-${i}`;
        if (!names.has(key)) {
            names.set(key, names.size);
        }

        clusterOf.set(i, names.get(key)!);
    }

    const items = input.lines.map((_, i) => i);
    const { precision, recall, f1 } = pairwiseF1(items, clusterOf, (i) => input.lines[i]!.person);
    return {
        meeting: input.meeting,
        truth: input.truth,
        diarizer: input.diarizer,
        lines: input.lines.length,
        people: new Set(input.lines.map((line) => line.person)).size,
        groups: new Set(groupOf.filter((group) => group !== null)).size,
        pairPrecision: precision ?? 0,
        pairRecall: recall ?? 0,
        pairF1: f1,
        uncovered: groupOf.filter((group) => group === null).length,
        onSegments: input.lines.filter((line) => saidOf(line)).length,
    };
}
