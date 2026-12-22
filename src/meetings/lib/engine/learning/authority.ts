import { isDeepStrictEqual } from "node:util";
import { logger } from "@genesiscz/utils/logger";
import { isPersonActor, type MeetingItem } from "@genesiscz/utils/meetings/record";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { JournalEntry } from "../../decision-actions";
import { shownValue } from "../../decision-journal";
import { relayedActor } from "../../relayed";

type Ratification = NonNullable<Parameters<typeof relayedActor>[0]["request"]>;

export interface AuthorityInput {
    /** As returned by DecisionJournal.read, newest first. Order matters for equal timestamps. */
    journal: readonly JournalEntry[];
    /** Live captures can check after-images. An archived journal must never read today's record. */
    liveItems?: ReadonlyMap<string, ReadonlyMap<string, MeetingItem>>;
    asOf: string;
    /** From the trusted request journal, never from an actor supplied by a caller. */
    ratifications?: ReadonlyMap<string, Ratification>;
}

export interface DecisionClaim {
    meeting: string;
    item: string;
    token: string;
    at: string;
    actor: JournalEntry["actor"];
    origin: "direct" | "ratified" | "derived" | "agent" | "unverified";
    disposition: "confirmed" | "negative" | "uncertain" | "disputed";
    parent?: string;
    shown?: string;
    /** Includes the exact question, choices, clip, shown proposal and evidence when recorded. */
    before?: MeetingItem;
    target: MeetingItem;
}

function originOf(entry: JournalEntry, item: MeetingItem, input: AuthorityInput): DecisionClaim["origin"] {
    const { actor, action } = entry;
    if (actor.kind === "agent") {
        return "agent";
    }
    if (
        !isPersonActor(actor.kind) ||
        entry.copiedFrom ||
        !entry.decided.includes(item.id) ||
        !isDeepStrictEqual(item.decision?.actor, actor) ||
        item.decision?.entry?.action !== action.kind
    ) {
        return "unverified";
    }
    if (
        (action.kind === "answer" && (entry.question !== item.id || action.knownAnswer)) ||
        ((action.kind === "confirm" || action.kind === "reject") &&
            (action.minConfidence !== undefined || !action.items.includes(item.id)))
    ) {
        return "derived";
    }
    if (actor.kind !== "request") {
        return "direct";
    }
    const request = input.ratifications?.get(actor.request);
    if (!request || request.id !== actor.request || !("replaces" in action) || !action.replaces) {
        return "unverified";
    }
    const earlier = input.journal.find(
        (row) =>
            row.meeting === entry.meeting && row.token === action.replaces && Date.parse(row.at) <= Date.parse(entry.at)
    );
    const items = action.kind === "answer" ? [item.id] : action.items;
    // Verification errors are a refusal. They must never turn a stale approval into identity authority.
    try {
        const verified = relayedActor({ request, meeting: entry.meeting, earlier, items, action });
        return isDeepStrictEqual(actor, verified) ? "ratified" : "unverified";
    } catch (error) {
        if (error instanceof Error) {
            logger.debug(
                { error, meeting: entry.meeting, token: entry.token, item: item.id },
                "ratification refused; the decision counts as unverified"
            );
            return "unverified";
        }
        throw error;
    }
}

function disposition(item: MeetingItem, entry: JournalEntry): DecisionClaim["disposition"] {
    if (item.status === "rejected") {
        return entry.action.kind === "reject" ? "negative" : "uncertain";
    }
    if (
        item.kind === "question" &&
        item.about === "speaker" &&
        (!item.answer ||
            !item.choices.some((choice) => sameName(item.answer!, choice)) ||
            item.answer.includes(" + ") ||
            item.answer.toLowerCase() === "none of these")
    ) {
        return "uncertain";
    }
    if (item.kind === "speaker-range" && (!item.speaker || item.segments?.length || (item.voices?.length ?? 0) > 1)) {
        return "uncertain";
    }
    return "confirmed";
}

/**
 * What a person decided about an item. `decides` is the list of lines that the answer named: `items recheck` shortens it
 * later (ADR 0116), and that changes nothing in the answer.
 */
function statement(item: MeetingItem) {
    return item.kind === "question" ? { ...item, decides: undefined } : item;
}

/** Status, decision and shown value. A refreshed evidence field does not end a decision. */
export function sameDecision(live: MeetingItem | undefined, after: MeetingItem): boolean {
    return (
        live?.status === after.status &&
        live.decision?.token === after.decision?.token &&
        shownValue(live) === shownValue(after)
    );
}

/** Rebuild the live token per item from its actual after images. Never use a later revertedBy in a historical view. */
export function authorityAt(input: AuthorityInput): DecisionClaim[] {
    const cutoff = Date.parse(input.asOf);
    if (!Number.isFinite(cutoff)) {
        throw new Error("An authority cutoff is required.");
    }
    const rows = input.journal.filter((entry) => Date.parse(entry.at) <= cutoff);
    const claims: DecisionClaim[] = [];
    for (const [meeting, entries] of Map.groupBy(rows, (entry) => entry.meeting)) {
        const byToken = new Map(entries.map((entry) => [entry.token, entry]));
        const seen = new Set<string>();
        const speakers = new Map<string, DecisionClaim[]>();
        for (const row of entries) {
            for (const { id, after } of row.changes) {
                if (seen.has(id)) {
                    continue;
                }
                seen.add(id);
                const live = input.liveItems?.get(meeting)?.get(id);
                if (!after || after.status === "suggested" || (input.liveItems && !sameDecision(live, after))) {
                    continue;
                }
                const entry = after.decision ? byToken.get(after.decision.token) : undefined;
                const change = entry?.changes.find((one) => one.id === id);
                const source = entry ?? row;
                const stands = change?.after && isDeepStrictEqual(statement(change.after), statement(after));
                const origin = entry && stands ? originOf(entry, after, input) : "unverified";
                const parent = "replaces" in source.action ? source.action.replaces : undefined;
                const claim: DecisionClaim = {
                    meeting,
                    item: id,
                    token: source.token,
                    actor: source.actor,
                    at: source.at,
                    origin,
                    disposition: disposition(after, source),
                    target: after,
                    shown: shownValue(change?.before),
                    before: change?.before,
                    parent: origin === "derived" ? source.token : parent,
                };
                claims.push(claim);
                if (
                    (origin !== "direct" && origin !== "ratified") ||
                    claim.disposition === "uncertain" ||
                    !(after.kind === "speaker-range" || (after.kind === "question" && after.about === "speaker"))
                ) {
                    continue;
                }
                const key = [
                    after.fromSec,
                    after.toSec,
                    after.evidence?.transcriptLine ?? "",
                    after.kind === "speaker-range" ? after.label : "",
                ].join("\0");
                const group = speakers.get(key) ?? [];
                group.push(claim);
                speakers.set(key, group);
            }
        }
        for (const group of speakers.values()) {
            const names = new Set(group.filter((c) => c.disposition === "confirmed").map((c) => shownValue(c.target)));
            if (names.size > 1 || group.some((c) => c.disposition === "negative" && names.has(shownValue(c.target)))) {
                for (const claim of group) {
                    claim.disposition = "disputed";
                }
            }
        }
    }
    return structuredClone(claims);
}
