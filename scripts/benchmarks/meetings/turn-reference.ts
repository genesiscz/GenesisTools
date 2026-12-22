import type { Detection, TurnRequest } from "../../../src/meetings/lib/engine/diarization/Diarizer";
import { type AnonymousTurn, scoreTurns } from "../../../src/meetings/lib/engine/diarization/turns";
import { MeetingEngine } from "../../../src/meetings/lib/engine/MeetingEngine";
import { modes, substitute } from "../../../src/meetings/lib/engine/modes";
import {
    containsSamples,
    type PhysicalSpan,
    pcmDigest,
    type VerifiedPcm,
    validPhysicalSpan,
} from "../../../src/meetings/lib/engine/signal/VerifiedPcm";

const backends = ["sherpa", "sherpa-wespeaker", "constrained", "frame-aware", "windowed"] as const;

/** A single request fixes the physical route. No references or captured labels enter inference. */
export async function probeTurnBackends(
    request: Omit<TurnRequest, "lines" | "models"> & Pick<Partial<TurnRequest>, "models">,
    { reverse = false }: { reverse?: boolean } = {}
) {
    const rows = [];
    for (const adapter of reverse ? backends.toReversed() : backends) {
        const mode = substitute(modes.automatic, { operation: "diarize", adapter });
        const start = performance.now();
        const result: Detection = request.models
            ? await new MeetingEngine(mode).diarizer.detect({ ...request, models: request.models, lines: [] })
            : { kind: "unavailable", reason: "No model capability in this run" };
        if (
            (result.kind === "ok" || result.kind === "empty") &&
            (result.pcmDigest !== request.pcm.address.pcmDigest || result.runtime?.backend !== adapter)
        ) {
            throw new Error("Unpaired detection");
        }
        rows.push({ adapter, parts: mode.parts, elapsedMs: performance.now() - start, result });
    }

    const ordered = reverse ? rows.reverse() : rows;
    const control = ordered.find((row) => row.adapter === "sherpa")?.result.runtime;
    for (const { adapter, result } of ordered) {
        const runtime = result.runtime;
        if (
            runtime &&
            ((adapter === "windowed" && runtime.settings.origin !== request.pcm.address.fromSample) ||
                (adapter === "frame-aware") !== (result.overlapWarnings !== undefined))
        ) {
            throw new Error("Unbound acoustic comparison inputs");
        }
        if (!runtime || !control) {
            continue;
        }
        const sameEncoder = control.embeddingDigest === runtime.embeddingDigest;
        if (
            control.segmentationDigest !== runtime.segmentationDigest ||
            (adapter === "sherpa-wespeaker") === sameEncoder ||
            ((adapter === "frame-aware" || adapter === "constrained") && control.nativeDigest !== runtime.nativeDigest)
        ) {
            throw new Error("Unexpected acoustic comparison inputs");
        }
    }
    return ordered;
}

/** Ignore process IDs and timings. Equal failures have no comparable audio. */
export function compareDetections(first: Detection, second: Detection) {
    if (first.kind !== second.kind) {
        return "changed";
    }
    if (!("turns" in first) && !("turns" in second)) {
        return first.reason === second.reason ? "unavailable" : "changed";
    }
    const { child: _first, ...a } = first;
    const { child: _second, ...b } = second;
    return Bun.deepEquals(a, b) ? "stable" : "changed";
}

/** An unordered mixture alone says nothing about simultaneous speech. Omit unjudged excerpts. */
type Excerpt = PhysicalSpan &
    ({ speaker: string; interaction?: never } | { speaker: null; interaction?: "handoff" | "overlap" });

function observe({ span, turns, rate }: { span: PhysicalSpan; turns: readonly AnonymousTurn[]; rate: number }) {
    const active = new Map<string, number>();
    const exclusive = new Map<string, number>();
    const events = turns
        .filter((t) => t.toSample > span.fromSample && t.fromSample < span.toSample)
        .flatMap((t) => [
            { at: Math.max(span.fromSample, t.fromSample), delta: 1, group: t.group },
            { at: Math.min(span.toSample, t.toSample), delta: -1, group: t.group },
        ])
        .sort((a, b) => a.at - b.at);

    let overlapSamples = 0;
    let exclusiveSamples = 0;
    let last = span.fromSample;
    for (const { at, delta, group } of events) {
        const length = at - last;
        if (length && active.size === 1) {
            const id = active.keys().next().value!;
            exclusive.set(id, (exclusive.get(id) ?? 0) + length);
            exclusiveSamples += length;
        } else if (active.size > 1) {
            overlapSamples += length;
        }
        const count = (active.get(group) ?? 0) + delta;
        if (count) {
            active.set(group, count);
        } else {
            active.delete(group);
        }
        last = at;
    }
    // Require a strict majority of exclusive speech and at least the matcher's minimum window.
    const dominant =
        [...exclusive].find(([, samples]) => samples >= Math.ceil(0.4 * rate) && samples * 2 > exclusiveSamples)?.[0] ??
        null;
    return {
        groups: new Set(events.map((e) => e.group)).size,
        exclusiveGroups: exclusive.size,
        exclusiveSamples,
        overlapSamples,
        dominant,
    };
}

interface Placement {
    readonly pcm: VerifiedPcm;
    readonly result: Detection;
}

/** Measure instability, not accuracy. The first run is a reference for time deltas only.
 * Anonymous numbers have no meaning across requests. Score pair relationships within each run. */
export function comparePlacements({
    left,
    right,
    span,
    probes,
}: {
    left: Placement;
    right: Placement;
    span: PhysicalSpan;
    probes: readonly PhysicalSpan[];
}) {
    const a = left.pcm.address;
    const b = right.pcm.address;
    if (
        a.lineageId !== b.lineageId ||
        a.pieceId !== b.pieceId ||
        a.clockMapId !== b.clockMapId ||
        a.track !== b.track ||
        a.sampleRate !== b.sampleRate ||
        !containsSamples(a, span) ||
        !containsSamples(b, span) ||
        pcmDigest(left.pcm.copySamples(span)) !== pcmDigest(right.pcm.copySamples(span))
    ) {
        throw new Error("Unpaired physical audio");
    }
    const ordered = probes.toSorted((x, y) => x.fromSample - y.fromSample);
    if (
        !ordered.length ||
        ordered.length > 512 ||
        ordered.some((p, i) => !containsSamples(span, p) || (i > 0 && ordered[i - 1]!.toSample > p.fromSample))
    ) {
        throw new Error("Invalid placement probes");
    }

    const restrict = ({ pcm, result }: Placement) => {
        if (
            !("turns" in result) ||
            result.pcmDigest !== pcm.address.pcmDigest ||
            result.turns.length > 10000 ||
            result.turns.some((t) => !containsSamples(pcm.address, t) || !t.group.trim())
        ) {
            throw new Error("Invalid or missing detection for the selected presentation");
        }
        return result.turns
            .filter((t) => t.toSample > span.fromSample && t.fromSample < span.toSample)
            .map((t) => ({
                fromSample: Math.max(t.fromSample, span.fromSample),
                toSample: Math.min(t.toSample, span.toSample),
                group: t.group,
            }));
    };
    const first = restrict(left);
    const second = restrict(right);
    const views = ordered.map(
        (p) =>
            [
                observe({ span: p, turns: first, rate: a.sampleRate }).dominant,
                observe({ span: p, turns: second, rate: a.sampleRate }).dominant,
            ] as const
    );
    let changedPairs = 0,
        comparablePairs = 0,
        lost = 0,
        gained = 0,
        bothMissing = 0;
    for (const [i, [x, y]] of views.entries()) {
        if (x === null || y === null) {
            if (x === null && y === null) {
                bothMissing++;
            } else if (y === null) {
                lost++;
            } else {
                gained++;
            }
            continue;
        }
        for (let j = 0; j < i; j++) {
            const [u, v] = views[j]!;
            if (u !== null && v !== null) {
                comparablePairs++;
                if ((x === u) !== (y === v)) {
                    changedPairs++;
                }
            }
        }
    }
    return { ...scoreTurns(first, second), comparablePairs, changedPairs, lost, gained, bothMissing };
}

/** For sparse listening labels. Only compare within one inference call. This is not a frame error rate. */
export function scoreExcerpts({
    references,
    turns,
    rate,
}: {
    references: readonly Excerpt[];
    turns: readonly AnonymousTurn[];
    rate: number;
}) {
    const sorted = references.toSorted((a, b) => a.fromSample - b.fromSample);
    if (
        !Number.isSafeInteger(rate) ||
        rate < 1 ||
        references.length > 512 ||
        turns.length > 10000 ||
        sorted.some(
            (r, i) =>
                !validPhysicalSpan(r) ||
                (r.speaker !== null && !r.speaker.trim()) ||
                (i > 0 && r.fromSample < sorted[i - 1]!.toSample)
        ) ||
        turns.some((t) => !validPhysicalSpan(t) || !t.group.trim())
    ) {
        throw new Error("Invalid excerpt reference or prediction");
    }
    const rows = references.map((span) => observe({ span, turns, rate }));
    let same = 0,
        different = 0,
        splits = 0,
        joins = 0,
        unresolved = 0,
        handoffs = 0,
        missedHandoffs = 0,
        overlaps = 0,
        missedOverlaps = 0,
        mixedLost = 0;
    for (const [i, left] of references.entries()) {
        if (left.speaker === null) {
            const row = rows[i]!;
            if (left.interaction === "handoff") {
                handoffs++;
                if (row.exclusiveGroups < 2 || row.overlapSamples > 0) {
                    missedHandoffs++;
                }
            } else if (left.interaction === "overlap") {
                overlaps++;
                if (!row.overlapSamples) {
                    missedOverlaps++;
                }
            }
            if (row.groups < 2) {
                mixedLost++;
            }
            continue;
        }
        for (let j = 0; j < i; j++) {
            const right = references[j]!;
            if (right.speaker === null) {
                continue;
            }
            const a = rows[i]!.dominant,
                b = rows[j]!.dominant;
            if (a === null || b === null) {
                unresolved++;
            } else if (left.speaker === right.speaker) {
                same++;
                if (a !== b) {
                    splits++;
                }
            } else {
                different++;
                if (a === b) {
                    joins++;
                }
            }
        }
    }
    return {
        rows,
        same,
        different,
        splits,
        joins,
        unresolved,
        mixedLost,
        handoffs,
        missedHandoffs,
        overlaps,
        missedOverlaps,
    };
}
