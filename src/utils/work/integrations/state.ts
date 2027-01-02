/** The run state of each integration on this Mac: one row of `intake_state`, with a lease, so two runs never read at once. */
import type { Database } from "bun:sqlite";
import type { Fix } from "@genesiscz/utils/genesis-tools/actions/define";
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
    /** The id that each scope had when the owner named it, by name (`ReadContext.bound`). */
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

/** A time in which an integration stood still. A new reason in the same time is the same stop, with the newest words. */
export interface IntakeStop {
    id: number;
    integration: string;
    from: string;
    /** null: it still stands. */
    to: string | null;
    outcome: "blocked" | "failed";
    problem: string | null;
    fix: Fix | null;
}

interface StopRow {
    id: number;
    integration: string;
    from_ts: string;
    to_ts: string | null;
    outcome: string;
    problem: string | null;
    fix_command: string | null;
    fix_sentence: string | null;
}

export interface RunEnd {
    started: Date;
    outcome: IntakeOutcome;
    problem: string | null;
    fix: Fix | null;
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
    /** Keeps the ids of these new names, and forgets the id of each name that is not in `named`. */
    bind(integration: string, named: readonly string[], learnt?: ReadonlyMap<string, string>): void;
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
    /** When the lease of a run ends by itself; null when no run has one. */
    heldUntil(integration: string, now: Date): string | null;
    /** The stop that is open now. */
    stop(integration: string): IntakeStop | null;
    /** The stops that touch this time, the oldest first. */
    stops(window: { from: Date; to: Date }): IntakeStop[];
}

const OUTCOME_OF: Readonly<Record<string, Outcome>> = { spotted: "waits", done: "done", dropped: "dropped" };
const outcomeOf = (state: string): Outcome => OUTCOME_OF[state] ?? "open";

function stopOf(row: StopRow): IntakeStop {
    return {
        id: row.id,
        integration: row.integration,
        from: row.from_ts,
        to: row.to_ts,
        outcome: row.outcome === "blocked" ? "blocked" : "failed",
        problem: row.problem,
        fix:
            row.fix_command === null || row.fix_sentence === null
                ? null
                : { command: row.fix_command, sentence: row.fix_sentence },
    };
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

        bind: db.transaction((integration, named, learnt = new Map()) => {
            const { bound } = peek(integration);
            const kept = Object.entries(bound).filter(([name]) => named.includes(name));

            if (learnt.size > 0 || kept.length < Object.keys(bound).length) {
                const saved = SafeJSON.stringify(Object.fromEntries([...kept, ...learnt]), { strict: true });
                db.run("INSERT OR IGNORE INTO intake_state (integration) VALUES (?)", [integration]);
                db.run("UPDATE intake_state SET bound = ? WHERE integration = ?", [saved, integration]);
            }
        }),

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

        end: db.transaction((integration: string, owner: string, run: RunEnd) => {
            const { started, outcome, problem, fix, read } = run;
            const ended = db.run(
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

            // Another run took over: what stands still is its to say.
            if (ended.changes === 0) {
                return;
            }

            if (outcome !== "blocked" && outcome !== "failed") {
                db.run("UPDATE intake_stops SET to_ts = ? WHERE integration = ? AND to_ts IS NULL", [
                    started.toISOString(),
                    integration,
                ]);
                return;
            }

            db.run(
                `INSERT INTO intake_stops (integration, from_ts, outcome, problem, fix_command, fix_sentence)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT (integration) WHERE to_ts IS NULL DO UPDATE SET outcome = excluded.outcome,
                     problem = excluded.problem, fix_command = excluded.fix_command, fix_sentence = excluded.fix_sentence`,
                [integration, started.toISOString(), outcome, problem, fix?.command ?? null, fix?.sentence ?? null]
            );
        }),

        heldUntil(integration, now) {
            const row = db
                .query<{ until: string }, [string, string]>(
                    `SELECT lease_until AS until FROM intake_state
                     WHERE integration = ? AND lease_owner IS NOT NULL AND lease_until > ?`
                )
                .get(integration, now.toISOString());
            return row?.until ?? null;
        },

        stop(integration) {
            const row = db
                .query<StopRow, [string]>("SELECT * FROM intake_stops WHERE integration = ? AND to_ts IS NULL")
                .get(integration);
            return row === null ? null : stopOf(row);
        },

        stops({ from, to }) {
            return db
                .query<StopRow, [string, string]>(
                    "SELECT * FROM intake_stops WHERE from_ts < ? AND (to_ts IS NULL OR to_ts > ?) ORDER BY from_ts"
                )
                .all(to.toISOString(), from.toISOString())
                .map(stopOf);
        },
    };
}
