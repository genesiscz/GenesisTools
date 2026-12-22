import { type PhysicalSpan, validPhysicalSpan } from "../signal/VerifiedPcm";
import type { AnonymousTurn } from "./turns";

// One 10 s segmentation window of context on each side. The middle owns every sample once.
const rate = 16000;
const core = 30 * rate;
const context = 10 * rate;
const width = core + 2 * context;
const minimum = Math.ceil(0.4 * rate);

export const windowGeometry = Object.freeze({ core, context, minimum });

function clip(turn: AnonymousTurn, span: PhysicalSpan): AnonymousTurn[] {
    const fromSample = Math.max(turn.fromSample, span.fromSample);
    const toSample = Math.min(turn.toSample, span.toSample);
    return fromSample < toSample ? [{ ...turn, fromSample, toSample }] : [];
}

function addTime({ totals, key, time }: { totals: Map<string, number>; key: string; time: number }) {
    totals.set(key, (totals.get(key) ?? 0) + time);
}

/** Match identities only when both views assign most of the same exclusive speech to each other.
 * Shared silence, duplicate turns and simultaneous speakers cannot cast a vote. */
export function correspondence({
    previous,
    current,
    shared,
}: {
    previous: AnonymousTurn[];
    current: AnonymousTurn[];
    shared: PhysicalSpan;
}) {
    const left = new Map<string, number>(),
        right = new Map<string, number>();
    const totalsLeft = new Map<string, number>(),
        totalsRight = new Map<string, number>();
    const votes = new Map<string, Map<string, number>>();
    const events = (turns: AnonymousTurn[], active: Map<string, number>) =>
        turns
            .flatMap((t) => clip(t, shared))
            .flatMap((t) => [
                { at: t.fromSample, group: t.group, delta: 1, active },
                { at: t.toSample, group: t.group, delta: -1, active },
            ]);
    const changes = [...events(previous, left), ...events(current, right)].sort((a, b) => a.at - b.at);
    let cursor = shared.fromSample;
    for (const { at, group, delta, active } of changes) {
        const duration = at - cursor;
        if (duration > 0) {
            const a = left.size === 1 ? left.keys().next().value : undefined;
            const b = right.size === 1 ? right.keys().next().value : undefined;
            if (a !== undefined) {
                addTime({ totals: totalsLeft, key: a, time: duration });
            }
            if (b !== undefined) {
                addTime({ totals: totalsRight, key: b, time: duration });
            }
            if (a !== undefined && b !== undefined) {
                const row = votes.get(a) ?? new Map<string, number>();
                addTime({ totals: row, key: b, time: duration });
                votes.set(a, row);
            }
        }

        const count = (active.get(group) ?? 0) + delta;
        if (count) {
            active.set(group, count);
        } else {
            active.delete(group);
        }
        cursor = at;
    }
    const ids = new Map<string, string>();
    for (const [a, row] of votes) {
        for (const [b, time] of row) {
            if (time >= minimum && 2 * time > totalsLeft.get(a)! && 2 * time > totalsRight.get(b)!) {
                ids.set(b, a);
            }
        }
    }
    return ids;
}

/** One detector request. Inputs and outputs use zero-based samples relative to the request.
 * Only the grid uses the physical recording origin. No group can escape into a later request. */
export class WindowedTurns {
    detect({
        samples,
        origin,
        infer,
    }: {
        samples: Float32Array;
        origin: number;
        infer: (input: Float32Array) => readonly AnonymousTurn[];
    }): AnonymousTurn[] {
        if (
            !Number.isSafeInteger(origin) ||
            origin < 0 ||
            !Number.isSafeInteger(origin + samples.length) ||
            !samples.length ||
            samples.length > 300 * rate ||
            !samples.every((v) => Math.abs(v) <= 1)
        ) {
            throw new RangeError("Invalid sampled route");
        }

        let previous: AnonymousTurn[] = [];
        type OwnedTurn = { fromSample: number; toSample: number; group: string };
        const output: OwnedTurn[] = [];
        let next = 0;
        const tails = new Map<string, OwnedTurn>();
        let remaining = 10000;
        for (let base = -(origin % core); base < samples.length; base += core) {
            const start = base - context;
            const fromSample = Math.max(0, start);
            const toSample = Math.min(samples.length, start + width);
            const input = new Float32Array(width);
            input.set(samples.subarray(fromSample, toSample), fromSample - start);
            const local = infer(input);
            remaining -= local.length;
            if (remaining < 0) {
                throw new RangeError("Too many windowed turns");
            }

            const current = local
                .flatMap((turn) => {
                    if (!turn.group.trim() || !validPhysicalSpan(turn) || turn.toSample > width) {
                        throw new RangeError("Invalid detection inside context");
                    }
                    return clip(
                        { group: turn.group, fromSample: turn.fromSample + start, toSample: turn.toSample + start },
                        { fromSample, toSample }
                    );
                })
                .sort((a, b) => a.fromSample - b.fromSample || a.toSample - b.toSample);
            const labels = correspondence({
                previous,
                current,
                shared: { fromSample, toSample: Math.min(toSample, base + context) },
            });
            previous = current.map((turn) => {
                let group = labels.get(turn.group);
                if (group === undefined) {
                    group = String(next++);
                    labels.set(turn.group, group);
                }
                return { ...turn, group };
            });
            for (const turn of previous.flatMap((t) => clip(t, { fromSample: base, toSample: base + core }))) {
                const last = tails.get(turn.group);
                if (last && turn.fromSample <= last.toSample) {
                    last.toSample = Math.max(last.toSample, turn.toSample);
                } else {
                    tails.set(turn.group, turn);
                    output.push(turn);
                }
            }
        }
        return output;
    }
}
