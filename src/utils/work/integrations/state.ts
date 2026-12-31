/** The run state of each integration on this Mac: one row of `intake_state`, with a lease, so two runs never read at once. */
import type { Database } from "bun:sqlite";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import type { Counts } from "./types";

export const INTAKE_LEASE_MS = 300_000;

export const INTAKE_OUTCOMES = ["ran", "off", "not-due", "busy", "blocked", "failed", "reads-nothing"] as const;
export type IntakeOutcome = (typeof INTAKE_OUTCOMES)[number];

/** What the last run that read something did: "14:05: 3 filed, 2 without a named person". */
export const lastReadSchema = z.object({
    at: z.string(),
    read: z.number(),
    made: z.number(),
    known: z.number(),
    counts: z.record(z.string(), z.number()),
    /** The scopes that were there and that nobody named. */
    unnamed: z.array(z.string()),
});
export type LastRead = z.output<typeof lastReadSchema> & { counts: Counts };

export interface IntakeRow {
    cursor: unknown;
    /** The scopes, settings and first day that the cursor was read with. */
    readWith: string | null;
    /** The day of an `intakeRun --since` that did not reach the end yet. */
    since: string | null;
    /** The START of the last run, so a run that took a minute does not move the next one. */
    lastRun: Date | null;
    outcome: string | null;
    problem: string | null;
    failures: number;
    lastRead: LastRead | null;
}

interface StateRow {
    cursor: string | null;
    read_with: string | null;
    since: string | null;
    last_run_ts: string | null;
    last_outcome: string | null;
    problem: string | null;
    failures: number;
    last_read: string | null;
}

export interface RunEnd {
    started: Date;
    outcome: IntakeOutcome;
    problem: string | null;
    /** null when the run read nothing: the row then keeps the last one that did. */
    read: LastRead | null;
}

export interface IntakeStore {
    /** The saved row, with nothing written: what a dry run and the status read. */
    peek(integration: string): IntakeRow;
    /** null while another run holds the lease. A `since` starts the read again from that day. */
    take(integration: string, lease: { owner: string; now: Date; since: string | null }): IntakeRow | null;
    /** After the write of a page. False when the lease is lost: the cursor stays, and the next run finds each key known. */
    advance(
        integration: string,
        lease: { owner: string; now: Date },
        saved: { cursor: unknown; readWith: string; since: string | null }
    ): boolean;
    /** Gives the lease back and keeps what the run did. */
    end(integration: string, owner: string, run: RunEnd): void;
}

export function intakeStore(db: Database): IntakeStore {
    const until = (now: Date) => new Date(now.getTime() + INTAKE_LEASE_MS).toISOString();
    const parsed = (text: string | null): unknown => (text === null ? null : SafeJSON.parse(text, { strict: true }));

    const peek = (integration: string): IntakeRow => {
        const row = db.query<StateRow, [string]>("SELECT * FROM intake_state WHERE integration = ?").get(integration);
        const read = lastReadSchema.safeParse(parsed(row?.last_read ?? null));
        return {
            cursor: parsed(row?.cursor ?? null),
            readWith: row?.read_with ?? null,
            since: row?.since ?? null,
            lastRun: row?.last_run_ts ? new Date(row.last_run_ts) : null,
            outcome: row?.last_outcome ?? null,
            problem: row?.problem ?? null,
            failures: row?.failures ?? 0,
            lastRead: read.success ? read.data : null,
        };
    };

    return {
        peek,

        take(integration, { owner, now, since }) {
            db.run("INSERT OR IGNORE INTO intake_state (integration) VALUES (?)", [integration]);
            const taken = db.run(
                `UPDATE intake_state SET lease_owner = ?1, lease_until = ?2, since = COALESCE(?3, since),
                     cursor = CASE WHEN ?3 IS NULL THEN cursor END
                 WHERE integration = ?4 AND (lease_owner IS NULL OR lease_until <= ?5)`,
                [owner, until(now), since, integration, now.toISOString()]
            );
            return taken.changes === 0 ? null : peek(integration);
        },

        advance(integration, { owner, now }, { cursor, readWith, since }) {
            const saved = cursor === null ? null : SafeJSON.stringify(cursor, { strict: true });
            const moved = db.run(
                `UPDATE intake_state SET cursor = COALESCE(?, cursor), read_with = ?, since = ?, lease_until = ?
                 WHERE integration = ? AND lease_owner = ? AND lease_until > ?`,
                [saved, readWith, since, until(now), integration, owner, now.toISOString()]
            );
            return moved.changes > 0;
        },

        end(integration, owner, { started, outcome, problem, read }) {
            db.run(
                `UPDATE intake_state SET lease_owner = NULL, lease_until = NULL, last_run_ts = ?, last_outcome = ?,
                     problem = ?, last_read = COALESCE(?, last_read), failures = CASE WHEN ? THEN failures + 1 ELSE 0 END
                 WHERE integration = ? AND lease_owner = ?`,
                [
                    started.toISOString(),
                    outcome,
                    problem,
                    read === null ? null : SafeJSON.stringify(read, { strict: true }),
                    outcome === "failed" ? 1 : 0,
                    integration,
                    owner,
                ]
            );
        },
    };
}
