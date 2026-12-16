import { nameKey } from "@genesiscz/utils/meetings/people";
import { dot, meanVoice, unit } from "../../voice-names";
import type { WindowEmbedding } from "../embedding/encode";
import { acousticDigest, containsSamples } from "../signal/VerifiedPcm";
import type { provisionalOccupancy } from "./occupancy";

type Feature = Extract<WindowEmbedding, { kind: "ok" }>;
export interface IdentityTarget {
    readonly id: string;
    readonly feature: Feature;
    readonly occupancy: ReturnType<typeof provisionalOccupancy>;
    /** Anonymous group local to a single inference run over a route. */
    readonly group: string;
    readonly groupModelDigest?: string;
    readonly speech: "single" | "overlap" | "unknown" | "playback" | "echo";
    /** Current, scoped answers and rejections from the caller's frozen journal view. */
    readonly direct?: string;
    readonly negative?: readonly string[];
}

interface Reference {
    readonly id: string;
    readonly person: string;
    readonly feature: Feature;
}

export interface IdentityRequest {
    readonly targets: readonly IdentityTarget[];
    /** An already authorized point-in-time view. Never read or edit the library here. */
    readonly references: readonly Reference[];
    readonly model: string;
    readonly gate: { readonly score: number; readonly margin: number };
}

interface Match {
    id: string;
    kind: "observed" | "supported" | "proposed" | "unresolved" | "mixed" | "answered";
    person?: string;
    reason: string;
    ranked: { person: string; score: number; references: string[] }[];
    missing: string[];
    sharedModel: boolean;
    support: string[];
}

function related(a: Feature, b: Feature) {
    return (
        a.pcmDigest === b.pcmDigest ||
        (a.address.lineageId === b.address.lineageId &&
            a.window.fromSample / a.address.sampleRate < b.window.toSample / b.address.sampleRate &&
            b.window.fromSample / b.address.sampleRate < a.window.toSample / a.address.sampleRate)
    );
}

function distinct<T extends { feature: Feature }>(rows: readonly T[]) {
    const selected: T[] = [];
    for (const row of rows) {
        if (!selected.some((prior) => related(prior.feature, row.feature))) {
            selected.push(row);
        }
    }
    return selected;
}

function compatible(a: Feature, b: Feature) {
    return (
        a.encoder === b.encoder &&
        a.model === b.model &&
        a.address.track === b.address.track &&
        a.address.channel === b.address.channel &&
        a.address.sampleRate === b.address.sampleRate &&
        a.embedding.length === b.embedding.length &&
        containsSamples(b.address, b.window)
    );
}

function rejected(target: IdentityTarget, person: string) {
    return target.negative?.some((other) => nameKey(other) === nameKey(person));
}

function measure(request: IdentityRequest, target: IdentityTarget): Match {
    const { id, occupancy, feature, speech, direct } = target;
    const { references, model, gate } = request;
    const result: Match = {
        id,
        kind: "unresolved",
        reason: "unusable feature",
        ranked: [],
        missing: [],
        support: [],
        sharedModel: !!target.groupModelDigest && model === `campplus:${target.groupModelDigest}`,
    };
    if (direct) {
        return rejected(target, direct)
            ? { ...result, reason: "disputed answer" }
            : { ...result, kind: "answered", person: direct, reason: "direct answer" };
    }

    if (occupancy.groups && occupancy.groups.length > 1) {
        return { ...result, kind: "mixed", reason: "multiple observed groups" };
    }

    if (occupancy.groups && occupancy.groups[0] !== target.group) {
        return { ...result, reason: "unobserved group" };
    }

    if (speech !== "single") {
        return { ...result, kind: speech === "overlap" ? "mixed" : "unresolved", reason: speech };
    }

    if (!occupancy.eligible.length) {
        return { ...result, kind: "observed", reason: "no eligible identity" };
    }

    const side = feature.address.track === "system" || feature.address.track === "source-call" ? "call" : "mic";
    const vector = unit([...feature.embedding]);
    if (
        !vector ||
        !feature.model ||
        feature.model !== model ||
        !compatible(feature, feature) ||
        side !== occupancy.side
    ) {
        return result;
    }

    const usable = references.filter(
        (r) => compatible(feature, r.feature) && !related(feature, r.feature) && unit([...r.feature.embedding])
    );
    for (const person of occupancy.eligible) {
        const matching = usable.filter((r) => nameKey(r.person) === nameKey(person));
        const rows = distinct(
            matching.filter(
                (r) =>
                    !usable.some(
                        (other) => nameKey(other.person) !== nameKey(person) && related(r.feature, other.feature)
                    )
            )
        );
        const prototype = meanVoice(rows.map((row) => [...row.feature.embedding]));
        if (!prototype) {
            result.missing.push(person);
            continue;
        }

        result.ranked.push({ person, score: dot(vector, prototype), references: rows.map((r) => r.id) });
    }
    result.ranked.sort((a, b) => b.score - a.score);
    const [best, second] = result.ranked;
    if (result.missing.length || !best || !second) {
        return { ...result, reason: result.missing.length ? "unsampled rival" : "no measured rival" };
    }

    if (rejected(target, best.person)) {
        return { ...result, reason: "negative answer" };
    }

    if (best.score <= second.score || best.score - second.score < gate.margin) {
        return { ...result, reason: "ambiguous" };
    }

    if (best.score < gate.score) {
        return { ...result, reason: "below gate" };
    }

    return { ...result, kind: "supported", person: best.person, reason: "independent match" };
}

function groupMatches(request: IdentityRequest, measured: Match[]): Match[] {
    const entries = request.targets.map((target, i) => ({ target, feature: target.feature, match: measured[i]! }));
    const grouped = Map.groupBy(entries, ({ target, feature }) => {
        const { lineageId, channel, track, pcmDigest, pieceId, clockMapId } = feature.address;
        return acousticDigest([
            target.group,
            target.groupModelDigest,
            lineageId,
            channel,
            track,
            pcmDigest,
            pieceId,
            clockMapId,
            feature.model,
            feature.encoder,
        ]);
    });
    const output = new Map<string, Match>();
    for (const members of grouped.values()) {
        const support = distinct(members.filter((row) => row.match.kind === "supported"));
        const owners = new Set(members.flatMap(({ match }) => (match.person ? [nameKey(match.person)] : [])));
        for (const { target, match } of members) {
            if (
                !target.group.trim() ||
                match.kind === "answered" ||
                match.kind === "mixed" ||
                match.kind === "observed"
            ) {
                continue;
            }

            if (owners.size > 1) {
                output.set(match.id, { ...match, kind: "unresolved", reason: "conflicting group", person: undefined });
                continue;
            }

            // The same encoder may have created the group. It supplies boundaries only, never a second
            // identity vote. Require two other disjoint matches and the same local winner with a real lead.
            const winner = match.ranked[0];
            if (match.reason !== "below gate" || !winner || winner.score <= 0 || !owners.has(nameKey(winner.person))) {
                continue;
            }

            // Give the target half of the weight even in a long group. Extra turns cannot drown out a poor match.
            const peers = support.filter(
                (row) =>
                    !related(target.feature, row.feature) &&
                    compatible(target.feature, row.feature) &&
                    row.match.ranked.length === match.ranked.length &&
                    match.ranked.every((local) =>
                        row.match.ranked.some((peer) => nameKey(peer.person) === nameKey(local.person))
                    )
            );
            const total = peers.reduce((sum, row) => sum + row.match.ranked[0]!.score, 0);
            if (peers.length >= 2 && (winner.score + total / peers.length) / 2 >= request.gate.score) {
                output.set(match.id, {
                    ...match,
                    kind: "proposed",
                    person: winner.person,
                    reason: "consistent group",
                    support: peers.map((p) => p.target.id),
                });
            }
        }
    }

    return measured.map((m) => output.get(m.id) ?? m);
}

const identityBindings = {
    independent: (_request, measured) => measured,
    "group-supported": groupMatches,
} satisfies Record<"independent" | "group-supported", typeof groupMatches>;

export function matchIdentities(binding: keyof typeof identityBindings, request: IdentityRequest): Match[] {
    const { targets, references, gate } = request;
    if (
        new Set(targets.map((t) => t.id)).size !== targets.length ||
        new Set(references.map((r) => r.id)).size !== references.length ||
        !(gate.margin >= 0 && gate.margin <= 2 && gate.score > 0 && gate.score <= 1)
    ) {
        throw new Error("Ambiguous identity addresses or invalid match gates");
    }

    return identityBindings[binding](
        request,
        targets.map((target) => measure(request, target))
    );
}

/** Score named identities without anonymous relabelling. A missing verified name is an explicit coverage loss. */
export function scoreIdentities(
    reference: readonly { id: string; person: string }[],
    predicted: readonly Pick<Match, "id" | "person">[]
) {
    const byId = new Map(predicted.map((row) => [row.id, row.person]));
    if (byId.size !== predicted.length || new Set(reference.map((row) => row.id)).size !== reference.length) {
        throw new Error("Ambiguous identity scoring addresses");
    }

    let correct = 0;
    let wrong = 0;
    let missing = 0;
    for (const row of reference) {
        const actual = byId.get(row.id);
        if (!actual) {
            missing++;
        } else if (nameKey(actual) === nameKey(row.person)) {
            correct++;
        } else {
            wrong++;
        }
    }
    return { correct, wrong, missing };
}
