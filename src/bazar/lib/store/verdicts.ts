import type { SQLQueryBindings } from "bun:sqlite";
import type { Sql } from "@app/bazar/lib/store/db";
import { toJson } from "@app/bazar/lib/store/json";
import type { VerdictRow } from "@app/bazar/lib/store/schema";

type Params = SQLQueryBindings[];

export interface NewVerdict {
    listingId: number;
    profile: string;
    class: string;
    flags: readonly string[];
    note: string | null;
    author: string;
    inputHash: string;
    priceCzkAt: number | null;
    at: string;
}

export function insertVerdict(sql: Sql, verdict: NewVerdict): number {
    const result = sql
        .query<never, Params>(
            `INSERT INTO verdicts (listing_id, profile, class, flags_json, note, author, input_hash, price_czk_at, at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
            verdict.listingId,
            verdict.profile,
            verdict.class,
            toJson(verdict.flags),
            verdict.note,
            verdict.author,
            verdict.inputHash,
            verdict.priceCzkAt,
            verdict.at
        );
    return Number(result.lastInsertRowid);
}

export function verdictsOf(sql: Sql, listingId: number, profile: string): VerdictRow[] {
    return sql
        .query<VerdictRow, Params>("SELECT * FROM verdicts WHERE listing_id = ? AND profile = ? ORDER BY id DESC")
        .all(listingId, profile);
}
