import type { PhysicalSpan } from "../signal/VerifiedPcm";
import type { AnonymousTurn } from "./turns";

const rate = 16000;
// The least shared exclusive speech that can carry a group from one window to the next.
const minimum = Math.ceil(0.4 * rate);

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
