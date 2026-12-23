/**
 * Grouping quality on truth lines: which hypothesis group covers a line, and how well the groups keep the lines of
 * one person together and those of two people apart. The arithmetic moved here from `room-pairs.ts`, which imports
 * it back.
 */
import type { LineScore, Span, SpeakerTurn } from "./types";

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
    return coverAll([stretch], turns);
}

/**
 * A line of one recording piece against the diarizer's sample turns. The group covers more than half of the recorder's
 * words (`said`, record seconds), else of the whole span; `covered` is the detected speech of the whole span.
 */
export function coverSaidLine(input: {
    line: { fromSample: number; toSample: number; said?: readonly Stretch[] };
    offsetSec: number;
    rate: number;
    turns: readonly GroupedStretch[];
}): { group: string | null; covered: number } {
    const { line, offsetSec, rate, turns } = input;
    const span = { from: line.fromSample, to: line.toSample };
    const said = (line.said ?? []).map(({ from, to }) => ({
        from: (from - offsetSec) * rate,
        to: (to - offsetSec) * rate,
    }));
    return { group: coverAll(said.length ? said : [span], turns).group, covered: coverOf(span, turns).covered };
}

/** `coverOf` over all the stretches together. The turns of one group may overlap: its cover is their union. */
function coverAll(
    stretches: readonly Stretch[],
    turns: readonly GroupedStretch[]
): { group: string | null; covered: number } {
    const length = unionLength(stretches.map(({ from, to }) => [from, to]));
    const inside = stretches.flatMap((stretch) =>
        turns.flatMap((turn) => {
            const from = Math.max(turn.from, stretch.from);
            const to = Math.min(turn.to, stretch.to);
            return to > from ? [{ group: turn.group, span: [from, to] as [number, number] }] : [];
        })
    );
    const [best] = [...Map.groupBy(inside, (part) => part.group)]
        .map(([group, parts]) => ({ group, size: unionLength(parts.map((part) => part.span)) }))
        .sort((a, b) => b.size - a.size);
    return {
        group: best?.group && best.size > length / 2 ? best.group : null,
        covered: unionLength(inside.map((part) => part.span)),
    };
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

/**
 * What "Play line" plays: the words of the line, so nobody waits through the pause before the next one. A row's own
 * times are played as they were asked for.
 */
export function playedSpan(options: {
    line: { fromSec: number; toSec: number };
    spoken: { fromSec: number; toSec: number } | undefined;
    asked: { fromSec?: number; toSec?: number } | undefined;
    edgeSec: number;
}): { startSec: number; endSec: number } {
    const { line, spoken, asked, edgeSec } = options;
    const own = asked?.fromSec !== undefined && asked.toSec !== undefined;
    const heard = own ? undefined : spoken;
    return {
        startSec: heard ? Math.max(line.fromSec, heard.fromSec - edgeSec) : line.fromSec,
        endSec: heard ? Math.min(line.toSec, heard.toSec + edgeSec) : line.toSec,
    };
}

/**
 * The lines of a page that asks for exactly these rows. A row's own times win over the candidate of the same number: the
 * page plays the seconds that were asked for. A row without times needs a candidate line.
 */
export function askedLines<T extends { index: number; fromSec: number; toSec: number; micShare: number }>(
    rows: ReadonlyArray<{ line: number; fromSec?: number; toSec?: number }>,
    candidates: readonly T[]
): Array<T | { index: number; fromSec: number; toSec: number; micShare: number }> {
    return rows
        .flatMap(({ line, fromSec, toSec }) =>
            fromSec !== undefined && toSec !== undefined
                ? { index: line, fromSec, toSec, micShare: 1 }
                : (candidates.find((one) => one.index === line) ?? [])
        )
        .sort((a, b) => a.fromSec - b.fromSec);
}

/** The reference speaker with most of the speech of each line, and with most of the speech under each group's lines. */
export function ownersOf(trial: {
    lines: ReadonlyArray<Span & { index: number; group: string }>;
    reference: readonly SpeakerTurn[];
}): { lines: Map<number, string>; groups: Map<string, string> } {
    const reference = [...trial.reference].sort((a, b) => a.start - b.start);
    const longest = Math.max(0, ...reference.map((turn) => turn.end - turn.start));
    const lines = new Map<number, string>();
    const perGroup = new Map<string, Map<string, number>>();
    const most = (seconds: ReadonlyMap<string, number>) => [...seconds].sort((a, b) => b[1] - a[1])[0]?.[0];
    for (const line of trial.lines) {
        let low = 0;
        let high = reference.length;
        while (low < high) {
            const middle = (low + high) >> 1;
            if (reference[middle]!.start < line.start - longest) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }

        const over = new Map<string, number>();
        const inGroup = perGroup.get(line.group) ?? new Map<string, number>();
        for (let i = low; i < reference.length && reference[i]!.start < line.end; i++) {
            const { start, end, speaker } = reference[i]!;
            const seconds = Math.min(end, line.end) - Math.max(start, line.start);
            if (seconds > 0) {
                over.set(speaker, (over.get(speaker) ?? 0) + seconds);
                inGroup.set(speaker, (inGroup.get(speaker) ?? 0) + seconds);
            }
        }

        const owner = most(over);
        if (owner !== undefined) {
            lines.set(line.index, owner);
            perGroup.set(line.group, inGroup);
        }
    }

    return { lines, groups: new Map([...perGroup].map(([group, seconds]) => [group, most(seconds)!])) };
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
        return coverAll(saidOf(line) ?? [{ from: line.fromSec, to: line.toSec }], turns).group;
    });
    // Numbers, not made-up names: a hypothesis file may use any speaker id.
    const names = new Map<string, number>();
    const clusterOf = new Map<number, number>();
    let clusters = 0;
    for (const [i, group] of groupOf.entries()) {
        const cluster = (group === null ? undefined : names.get(group)) ?? clusters++;
        if (group !== null) {
            names.set(group, cluster);
        }

        clusterOf.set(i, cluster);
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
