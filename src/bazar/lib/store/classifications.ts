import type { SQLQueryBindings } from "bun:sqlite";
import type { Classification } from "@app/bazar/lib/profiles/types";
import type { Sql } from "@app/bazar/lib/store/db";
import { toJson } from "@app/bazar/lib/store/json";
import type { ClassificationRow, ListingClassRow } from "@app/bazar/lib/store/schema";

type Params = SQLQueryBindings[];

export function getClassification(sql: Sql, listingId: number, profile: string): ClassificationRow | null {
    return sql
        .query<ClassificationRow, Params>("SELECT * FROM classifications WHERE listing_id = ? AND profile = ?")
        .get(listingId, profile);
}

export function upsertClassification<C extends string>(
    sql: Sql,
    input: { listingId: number; profile: string; result: Classification<C>; at: string }
): void {
    const r = input.result;
    sql.query<never, Params>(
        `INSERT INTO classifications (listing_id, profile, ladder_version, input_hash, class, likely, confidence, rule_id,
            evidence_json, flags_json, classified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (listing_id, profile) DO UPDATE SET ladder_version = excluded.ladder_version,
            input_hash = excluded.input_hash, class = excluded.class, likely = excluded.likely,
            confidence = excluded.confidence, rule_id = excluded.rule_id, evidence_json = excluded.evidence_json,
            flags_json = excluded.flags_json, classified_at = excluded.classified_at`
    ).run(
        input.listingId,
        input.profile,
        r.ladderVersion,
        r.inputHash,
        r.class,
        r.likely,
        r.confidence,
        r.ruleId,
        toJson(r.evidence),
        toJson(r.flags),
        input.at
    );
}

/** The class every reader uses: the newest verdict whose input hash still matches, else the ladder. */
export function getEffectiveClass(sql: Sql, listingId: number, profile: string): ListingClassRow | null {
    return sql
        .query<ListingClassRow, Params>("SELECT * FROM listing_class WHERE listing_id = ? AND profile = ?")
        .get(listingId, profile);
}

export function effectiveClassesOf(
    sql: Sql,
    listingIds: readonly number[],
    profile: string
): Map<number, ListingClassRow> {
    const out = new Map<number, ListingClassRow>();

    for (let i = 0; i < listingIds.length; i += 500) {
        const chunk = listingIds.slice(i, i + 500);

        if (chunk.length === 0) {
            continue;
        }

        const marks = chunk.map(() => "?").join(", ");
        const rows = sql
            .query<ListingClassRow, Params>(
                `SELECT * FROM listing_class WHERE profile = ? AND listing_id IN (${marks})`
            )
            .all(profile, ...chunk);

        for (const row of rows) {
            out.set(row.listing_id, row);
        }
    }

    return out;
}

/** Active listings whose stored ladder answer is older than the profile version. */
export function staleLadderListingIds(sql: Sql, profile: string, version: number): number[] {
    return sql
        .query<{ id: number }, Params>(
            `SELECT l.id FROM listings l LEFT JOIN classifications c ON c.listing_id = l.id AND c.profile = ?
             WHERE l.state != 'gone' AND (c.listing_id IS NULL OR c.ladder_version < ?)`
        )
        .all(profile, version)
        .map((r) => r.id);
}
