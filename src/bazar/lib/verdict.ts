import { classifierInput } from "@app/bazar/lib/engine/classify";
import type { AnyProfile, Classifier } from "@app/bazar/lib/engine/types";
import { getClassification, getEffectiveClass } from "@app/bazar/lib/store/classifications";
import { setCursor } from "@app/bazar/lib/store/cursors";
import { immediate, type Sql } from "@app/bazar/lib/store/db";
import { getEvent, insertEvent, maxEventIdOfRunsUpTo } from "@app/bazar/lib/store/events";
import { getListingByKey } from "@app/bazar/lib/store/listings";
import { getRun, runForOutOfRunEvent } from "@app/bazar/lib/store/runs";
import type { ListingRow } from "@app/bazar/lib/store/schema";
import { insertVerdict } from "@app/bazar/lib/store/verdicts";

export interface VerdictInputRow {
    key: string;
    /** The listing's inputHash from the brief: the text the author judged. */
    inputHash: string;
    class: string;
    flags?: string[];
    note?: string;
}

export type VerdictRefusal = "unknown_listing" | "unknown_class" | "not_classified" | "stale_input_hash" | "no_run";

export type VerdictRowResult =
    | { key: string; status: "applied"; verdictId: number; from: string | null; to: string; reclassified: boolean }
    | { key: string; status: "refused"; reason: VerdictRefusal; expectedInputHash?: string };

/**
 * The inputHash of the listing's current text, from the same classifier the runs use: what a verdict must have been
 * judged on.
 */
export function currentInputHash(input: { classify: Classifier; profile: AnyProfile; listing: ListingRow }): string {
    return input.classify(input.profile, classifierInput(input.listing)).inputHash;
}

/** Narrows a verdicts file from unknown. Each bad row is reported by index; the good rows still apply. */
export function parseVerdictRows(value: unknown): { rows: VerdictInputRow[]; errors: string[] } {
    const rows: VerdictInputRow[] = [];
    const errors: string[] = [];

    if (!Array.isArray(value)) {
        return { rows, errors: ["the verdicts file must hold a JSON array"] };
    }

    value.forEach((item: unknown, index) => {
        if (item === null || typeof item !== "object") {
            errors.push(`row ${index}: not an object`);
            return;
        }

        const key = "key" in item && typeof item.key === "string" ? item.key : null;
        const inputHash = "inputHash" in item && typeof item.inputHash === "string" ? item.inputHash : null;
        const cls = "class" in item && typeof item.class === "string" ? item.class : null;

        if (!key || !inputHash || !cls) {
            errors.push(`row ${index}: key, inputHash and class are required strings`);
            return;
        }

        const flags =
            "flags" in item && Array.isArray(item.flags)
                ? item.flags.filter((f: unknown): f is string => typeof f === "string")
                : [];
        const note = "note" in item && typeof item.note === "string" ? item.note : undefined;
        rows.push({ key, inputHash, class: cls, flags, note });
    });

    return { rows, errors };
}

/**
 * Writes verdicts in one transaction. A row whose inputHash no longer matches the listing's current hash is refused
 * and reported; the others apply. A verdict that changes the effective class writes a reclassified event (cause
 * verdict, class_at_event the new class) against the newest finished run (G4/G5: an event outside a run).
 * The caller holds the run lock, so this event never lands among the events of a running run.
 */
export function applyVerdicts(input: {
    sql: Sql;
    profileId: string;
    profile: AnyProfile;
    /** The classifier the runs use; its inputHash of the current listing text is the one a row must match. */
    classify: Classifier;
    author: string;
    rows: readonly VerdictInputRow[];
    now: Date;
}): VerdictRowResult[] {
    const { sql, profileId } = input;
    const at = input.now.toISOString();

    return immediate(sql, () => {
        const runId = runForOutOfRunEvent(sql);
        const results: VerdictRowResult[] = [];

        for (const row of input.rows) {
            if (runId === null) {
                results.push({ key: row.key, status: "refused", reason: "no_run" });
                continue;
            }

            const listing = getListingByKey(sql, row.key);

            if (!listing) {
                results.push({ key: row.key, status: "refused", reason: "unknown_listing" });
                continue;
            }

            if (!input.profile.classes.includes(row.class)) {
                results.push({ key: row.key, status: "refused", reason: "unknown_class" });
                continue;
            }

            const classification = getClassification(sql, listing.id, profileId);

            if (!classification) {
                results.push({ key: row.key, status: "refused", reason: "not_classified" });
                continue;
            }

            // Compared with the listing text itself, not the stored classification: a run that stopped between writing
            // the text and classifying it leaves the classification with the old hash.
            const currentHash = currentInputHash({ classify: input.classify, profile: input.profile, listing });

            if (currentHash !== row.inputHash) {
                results.push({
                    key: row.key,
                    status: "refused",
                    reason: "stale_input_hash",
                    expectedInputHash: currentHash,
                });
                continue;
            }

            const before = getEffectiveClass(sql, listing.id, profileId);
            const verdictId = insertVerdict(sql, {
                listingId: listing.id,
                profile: profileId,
                class: row.class,
                flags: row.flags ?? [],
                note: row.note ?? null,
                author: input.author,
                inputHash: row.inputHash,
                priceCzkAt: listing.price_kind === "exact" ? listing.price_czk : null,
                at,
            });
            const after = getEffectiveClass(sql, listing.id, profileId);
            const changed = before?.class !== after?.class;

            if (changed && after) {
                insertEvent(sql, {
                    runId,
                    at,
                    listingId: listing.id,
                    kind: "reclassified",
                    profile: profileId,
                    old: { class: before?.class ?? null, decidedBy: before?.decided_by ?? null },
                    new: { class: after.class, decidedBy: after.decided_by, cause: "verdict", author: input.author },
                    classAtEvent: after.class,
                    dedupe: `verdict:${verdictId}`,
                });
            }

            results.push({
                key: row.key,
                status: "applied",
                verdictId,
                from: before?.class ?? null,
                to: after?.class ?? row.class,
                reclassified: changed,
            });
        }

        return results;
    });
}

/** G4: a cursor stores the last event id its consumer read. --run converts to the last event of that finished run. */
export function ackCursor(
    sql: Sql,
    input: { name: string; eventId?: number; runId?: number; now: Date }
): { name: string; lastEventId: number } {
    let lastEventId: number;

    if (input.eventId !== undefined) {
        if (input.eventId !== 0 && !getEvent(sql, input.eventId)) {
            throw new Error(`event ${input.eventId} does not exist`);
        }

        lastEventId = input.eventId;
    } else if (input.runId !== undefined) {
        const run = getRun(sql, input.runId);

        if (!run) {
            throw new Error(`run ${input.runId} does not exist`);
        }

        if (run.finished_at === null) {
            throw new Error(`run ${input.runId} has not finished`);
        }

        lastEventId = maxEventIdOfRunsUpTo(sql, input.runId);
    } else {
        throw new Error("cursor ack needs --event <id> or --run <id>");
    }

    setCursor(sql, { name: input.name, lastEventId, at: input.now.toISOString() });
    return { name: input.name, lastEventId };
}
