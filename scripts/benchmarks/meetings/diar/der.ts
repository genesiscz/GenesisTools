/**
 * Diarization error rate as md-eval and pyannote.metrics count it: every scored second of reference speech is one
 * unit per active reference speaker. On each stretch with R reference and H hypothesis speakers, missed is
 * max(0, R - H), false alarm max(0, H - R), confusion min(R, H) minus the hypothesis speakers mapped onto an active
 * reference speaker. The mapping is the one-to-one assignment with the most shared time (Hungarian method).
 */
import type { DerOptions, DerScore, Span, SpeakerTurn } from "./types";

type Speakers = Map<string, Span[]>;

/** Per speaker, the union of its turns: a speaker counts once on a stretch however many turns cover it. */
function bySpeaker(turns: readonly SpeakerTurn[]): Speakers {
    const grouped = new Map<string, Span[]>();
    for (const turn of turns) {
        if (turn.end > turn.start) {
            grouped.set(turn.speaker, [...(grouped.get(turn.speaker) ?? []), turn]);
        }
    }

    return new Map([...grouped].map(([speaker, spans]) => [speaker, union(spans)]));
}

export function union(spans: readonly Span[]): Span[] {
    const sorted = [...spans].filter((s) => s.end > s.start).sort((a, b) => a.start - b.start);
    const merged: Span[] = [];
    for (const span of sorted) {
        const last = merged.at(-1);
        if (last && span.start <= last.end) {
            merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, span.end) };
        } else {
            merged.push({ start: span.start, end: span.end });
        }
    }

    return merged;
}

/** `spans` minus `cut`; both are unions (sorted, disjoint). */
function subtract(spans: readonly Span[], cut: readonly Span[]): Span[] {
    const result: Span[] = [];
    let k = 0;
    for (const span of spans) {
        let start = span.start;
        while (k < cut.length && cut[k]!.end <= start) {
            k++;
        }

        let j = k;
        while (j < cut.length && cut[j]!.start < span.end) {
            if (cut[j]!.start > start) {
                result.push({ start, end: cut[j]!.start });
            }

            start = Math.max(start, cut[j]!.end);
            j++;
        }

        if (start < span.end) {
            result.push({ start, end: span.end });
        }
    }

    return result;
}

/** Stretches where two or more reference speakers talk. */
function overlapOf(speakers: Speakers): Span[] {
    const events = [...speakers.values()]
        .flat()
        .flatMap((span) => [
            { at: span.start, step: 1 },
            { at: span.end, step: -1 },
        ])
        .sort((a, b) => a.at - b.at || a.step - b.step);
    const spans: Span[] = [];
    let active = 0;
    let from = 0;
    for (const event of events) {
        const before = active;
        active += event.step;
        if (before < 2 && active >= 2) {
            from = event.at;
        } else if (before >= 2 && active < 2 && event.at > from) {
            spans.push({ start: from, end: event.at });
        }
    }

    return union(spans);
}

/** The scored region: the UEM (or the extent of both sides) without the collars and, if asked, the overlap. */
function scoredRegion(reference: Speakers, hypothesis: Speakers, options: DerOptions): Span[] {
    const all = [...reference.values(), ...hypothesis.values()].flat();
    const whole = all.length
        ? [{ start: Math.min(...all.map((s) => s.start)), end: Math.max(...all.map((s) => s.end)) }]
        : [];
    let region = union(options.scored ?? whole);
    if (options.collar > 0) {
        const boundaries = [...reference.values()]
            .flat()
            .flatMap((span) => [span.start, span.end])
            .map((at) => ({ start: at - options.collar, end: at + options.collar }));
        region = subtract(region, union(boundaries));
    }

    if (options.skipOverlap) {
        region = subtract(region, overlapOf(reference));
    }

    return region;
}

/** The stretches between consecutive boundaries inside the region, each with its active speakers. */
function* stretches(
    region: readonly Span[],
    reference: Speakers,
    hypothesis: Speakers
): Generator<{ duration: number; ref: string[]; hyp: string[] }> {
    const points = new Set<number>();
    for (const span of [...region, ...[...reference.values()].flat(), ...[...hypothesis.values()].flat()]) {
        points.add(span.start);
        points.add(span.end);
    }

    const sorted = [...points].sort((a, b) => a - b);
    const cursor = (speakers: Speakers) => {
        const at = new Map([...speakers.keys()].map((speaker) => [speaker, 0]));
        return (time: number) => {
            const active: string[] = [];
            for (const [speaker, spans] of speakers) {
                let k = at.get(speaker)!;
                while (k < spans.length && spans[k]!.end <= time) {
                    k++;
                }

                at.set(speaker, k);
                if (k < spans.length && spans[k]!.start <= time) {
                    active.push(speaker);
                }
            }

            return active;
        };
    };
    const inRegion = cursor(new Map([["", region as Span[]]]));
    const refAt = cursor(reference);
    const hypAt = cursor(hypothesis);
    for (let i = 0; i + 1 < sorted.length; i++) {
        const mid = (sorted[i]! + sorted[i + 1]!) / 2;
        if (!inRegion(mid).length) {
            continue;
        }

        yield { duration: sorted[i + 1]! - sorted[i]!, ref: refAt(mid), hyp: hypAt(mid) };
    }
}

/**
 * The assignment of rows to columns with the largest total weight (Kuhn-Munkres on the padded square matrix).
 * Returns the column of each row, or -1.
 */
export function maxAssignment(weights: readonly (readonly number[])[]): number[] {
    const rows = weights.length;
    const cols = rows ? weights[0]!.length : 0;
    const n = Math.max(rows, cols);
    if (!n) {
        return [];
    }

    const top = Math.max(0, ...weights.flat());
    const cost = (i: number, j: number) => top - (i < rows && j < cols ? weights[i]![j]! : 0);
    const u = new Array<number>(n + 1).fill(0);
    const v = new Array<number>(n + 1).fill(0);
    const owner = new Array<number>(n + 1).fill(0);
    const way = new Array<number>(n + 1).fill(0);
    for (let i = 1; i <= n; i++) {
        owner[0] = i;
        let j0 = 0;
        const min = new Array<number>(n + 1).fill(Number.POSITIVE_INFINITY);
        const used = new Array<boolean>(n + 1).fill(false);
        do {
            used[j0] = true;
            const i0 = owner[j0]!;
            let delta = Number.POSITIVE_INFINITY;
            let j1 = 0;
            for (let j = 1; j <= n; j++) {
                if (used[j]) {
                    continue;
                }

                const reduced = cost(i0 - 1, j - 1) - u[i0]! - v[j]!;
                if (reduced < min[j]!) {
                    min[j] = reduced;
                    way[j] = j0;
                }

                if (min[j]! < delta) {
                    delta = min[j]!;
                    j1 = j;
                }
            }

            for (let j = 0; j <= n; j++) {
                if (used[j]) {
                    u[owner[j]!]! += delta;
                    v[j]! -= delta;
                } else {
                    min[j]! -= delta;
                }
            }

            j0 = j1;
        } while (owner[j0] !== 0);
        do {
            const j1 = way[j0]!;
            owner[j0] = owner[j1]!;
            j0 = j1;
        } while (j0);
    }

    const columnOf = new Array<number>(rows).fill(-1);
    for (let j = 1; j <= n; j++) {
        const i = owner[j]! - 1;
        if (i < rows && j - 1 < cols) {
            columnOf[i] = j - 1;
        }
    }

    return columnOf;
}

export function scoreDer(
    reference: readonly SpeakerTurn[],
    hypothesis: readonly SpeakerTurn[],
    options: DerOptions
): DerScore {
    const ref = bySpeaker(reference);
    const hyp = bySpeaker(hypothesis);
    const region = scoredRegion(ref, hyp, options);
    const refIds = [...ref.keys()];
    const hypIds = [...hyp.keys()];
    const shared = hypIds.map(() => refIds.map(() => 0));
    const parts = [...stretches(region, ref, hyp)];
    for (const { duration, ref: r, hyp: h } of parts) {
        for (const speaker of h) {
            for (const other of r) {
                shared[hypIds.indexOf(speaker)]![refIds.indexOf(other)]! += duration;
            }
        }
    }

    const mapping: Record<string, string> = {};
    for (const [i, j] of maxAssignment(shared).entries()) {
        if (j >= 0 && shared[i]![j]! > 0) {
            mapping[hypIds[i]!] = refIds[j]!;
        }
    }

    let total = 0;
    let missed = 0;
    let falseAlarm = 0;
    let confusion = 0;
    for (const { duration, ref: r, hyp: h } of parts) {
        const active = new Set(r);
        const correct = h.filter((speaker) => {
            const mapped = mapping[speaker];
            return mapped !== undefined && active.has(mapped);
        }).length;
        total += duration * r.length;
        missed += duration * Math.max(0, r.length - h.length);
        falseAlarm += duration * Math.max(0, h.length - r.length);
        confusion += duration * (Math.min(r.length, h.length) - correct);
    }

    return {
        total,
        missed,
        falseAlarm,
        confusion,
        der: total > 0 ? (missed + falseAlarm + confusion) / total : 0,
        mapping,
        referenceSpeakers: refIds.length,
        hypothesisSpeakers: hypIds.length,
    };
}
