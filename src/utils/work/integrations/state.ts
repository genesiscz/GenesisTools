/** The run state of each integration on this Mac: one row of `intake_state`, with a lease, so two runs never read at once. */
import type { Database } from "bun:sqlite";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import { ORIGIN_KEY_SQL } from "../store/schema";
import { type IntakeOutcome, type LastRead, lastReadSchema } from "./shapes";
import type { Outcome } from "./types";

const boundSchema = z.record(z.string(), z.string());

export const INTAKE_LEASE_MS = 300_000;
/** So many earlier items tell a source what the owner thinks of its finds, and which of them still stand. */
export const OUTCOMES_KEPT = 1000;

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
    /** The id that each named scope had at its first read, by name (`ReadContext.bound`). */
    bound: Record<string, string>;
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
    bound: string | null;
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
    /** Keeps the ids of the named scopes. False when the lease is lost. */
    bind(integration: string, lease: { owner: string; now: Date }, bound: ReadonlyMap<string, string>): boolean;
    /** Forgets the id of each name that is not in `named`. */
    unbind(integration: string, named: readonly string[]): void;
    /** Counts one call of the model on this day; false when the limit is reached. */
    countJudge(integration: string, day: string, limit: number): boolean;
    /** Takes the last one back, because nothing was sent. */
    uncountJudge(integration: string, day: string): void;
    /** How many calls this day had. */
    judgeCalls(integration: string, day: string): number;
    /** What became of the newest items of an integration, by the source's own id. */
    outcomes(integration: string): Map<string, Outcome>;
    /** How many of these changes made an item; the others gave a known one more keys. */
    made(changes: readonly number[]): number;
    /** Gives the lease back and keeps what the run did. */
    end(integration: string, owner: string, run: RunEnd): void;
}

const OUTCOME_OF: Readonly<Record<string, Outcome>> = { spotted: "waits", done: "done", dropped: "dropped" };
const outcomeOf = (state: string): Outcome => OUTCOME_OF[state] ?? "open";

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
            bound: boundSchema.safeParse(parsed(row?.bound ?? null)).data ?? {},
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

        bind(integration, { owner, now }, bound) {
            const kept = db.run(
                `UPDATE intake_state SET bound = ?
                 WHERE integration = ? AND lease_owner = ? AND lease_until > ?`,
                [SafeJSON.stringify(Object.fromEntries(bound), { strict: true }), integration, owner, now.toISOString()]
            );
            return kept.changes > 0;
        },

        unbind(integration, named) {
            const { bound } = peek(integration);
            const kept = Object.entries(bound).filter(([name]) => named.includes(name));

            if (kept.length < Object.keys(bound).length) {
                const saved = SafeJSON.stringify(Object.fromEntries(kept), { strict: true });
                db.run("UPDATE intake_state SET bound = ? WHERE integration = ?", [saved, integration]);
            }
        },

        countJudge(integration, day, limit) {
            const counted = db.run(
                `UPDATE intake_state SET judge_calls = CASE WHEN judge_day = ?1 THEN judge_calls + 1 ELSE 1 END, judge_day = ?1
                 WHERE integration = ?2 AND (CASE WHEN judge_day = ?1 THEN judge_calls ELSE 0 END) < ?3`,
                [day, integration, limit]
            );
            return counted.changes > 0;
        },

        uncountJudge(integration, day) {
            db.run(
                "UPDATE intake_state SET judge_calls = judge_calls - 1 WHERE integration = ? AND judge_day = ? AND judge_calls > 0",
                [integration, day]
            );
        },

        judgeCalls(integration, day) {
            const row = db
                .query<{ calls: number }, [string, string]>(
                    "SELECT judge_calls AS calls FROM intake_state WHERE integration = ? AND judge_day = ?"
                )
                .get(integration, day);
            return row?.calls ?? 0;
        },

        outcomes(integration) {
            const rows = db
                .query<{ key: string; state: string }, [number, string, number]>(
                    `SELECT substr(${ORIGIN_KEY_SQL}, ?) AS key, state FROM items
                     WHERE ${ORIGIN_KEY_SQL} IS NOT NULL AND instr(${ORIGIN_KEY_SQL}, ?) = 1
                     ORDER BY updated_ts DESC LIMIT ?`
                )
                .all(integration.length + 2, `${integration}:`, OUTCOMES_KEPT);
            return new Map(rows.map(({ key, state }) => [key, outcomeOf(state)]));
        },

        made(changes) {
            const row = db
                .query<{ made: number }, [string]>(
                    "SELECT COUNT(*) AS made FROM changes WHERE kind = 'created' AND seq IN (SELECT value FROM json_each(?))"
                )
                .get(SafeJSON.stringify(changes, { strict: true }));
            return row?.made ?? 0;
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
