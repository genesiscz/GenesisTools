import type { Database } from "bun:sqlite";
import { runMigrations } from "@genesiscz/utils/database/migrations";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import {
    type Failure,
    fail,
    hash,
    kindLimits,
    limits,
    type Status,
    type Submission,
    statusSchema,
    submissionSchema,
} from "./contract";

const receipt = statusSchema.safeExtend({
    owner: hash,
    createdMs: z.number().int(),
    operation: z.enum(["turns", "select", "name-voices", "summarize"]),
    forgetMs: z.number().int(),
});
export type Receipt = z.infer<typeof receipt>;
export type Outcome = Receipt | Failure;
interface Transition {
    owner: string;
    intent: string;
    expectedSeq: number;
    next: Status["status"];
}
export function terminal(row: Status) {
    return row.status.state === "done" || row.status.state === "stopped";
}
function decode(row: { data: string }) {
    return receipt.parse(SafeJSON.parse(row.data, { strict: true }));
}

/** A single host owns worker memory. Only the receipt survives a restart. */
export class Ledger {
    constructor(
        private db: Database,
        private now: () => number
    ) {
        runMigrations(
            db,
            [
                {
                    id: "compute-v1",
                    description: "Remember admitted anonymous jobs without their payload",
                    apply(d) {
                        d.run(
                            "CREATE TABLE compute_receipts (owner TEXT, intent TEXT, data TEXT NOT NULL, forget INTEGER NOT NULL, PRIMARY KEY(owner,intent))"
                        );
                    },
                },
            ],
            { tableName: "compute_receipts" }
        );
    }
    read(owner: string, intent: string): Outcome {
        const found = this.db
            .query<{ data: string }, [string, string, number]>(
                "SELECT data FROM compute_receipts WHERE owner=? AND intent=? AND forget>?"
            )
            .get(owner, intent, this.now());
        return found ? decode(found) : fail("missing");
    }
    private rows() {
        return this.db.query<{ data: string }, []>("SELECT data FROM compute_receipts").all().map(decode);
    }
    private write(value: Receipt) {
        const row = receipt.parse(value);
        this.db.run("INSERT OR REPLACE INTO compute_receipts VALUES(?,?,?,?)", [
            row.owner,
            row.intent,
            SafeJSON.stringify(row),
            row.forgetMs,
        ]);
        return row;
    }
    claim(owner: string, value: Submission): Outcome {
        const valid = submissionSchema.safeParse(value);
        if (!valid.success || !hash.safeParse(owner).success) {
            return fail("invalid");
        }
        const submission = valid.data;
        return this.db
            .transaction((): Outcome => {
                const now = this.now();
                this.db.run("DELETE FROM compute_receipts WHERE forget<=?", [now]);
                const old = this.read(owner, submission.intent);
                const requestHash = sha256Json(submission);
                if (!("fault" in old)) {
                    return old.requestHash === requestHash ? old : fail("conflict");
                }
                if (submission.createdMs > now + 1000 || now - submission.createdMs > 60000) {
                    return fail("expired");
                }
                const rows = this.rows();
                const active = rows.filter((r) => !terminal(r));
                if (
                    rows.length >= 32 ||
                    active.length >= 8 ||
                    active.filter((r) => r.status.state === "awaiting").length >= 4
                ) {
                    return fail("limit");
                }
                return this.write({
                    v: 1,
                    owner,
                    intent: submission.intent,
                    requestHash,
                    createdMs: now,
                    operation: submission.spec.kind,
                    seq: 0,
                    status: { state: "awaiting" },
                    expiresMs: now + 10000,
                    forgetMs: now + limits.retention,
                });
            })
            .immediate();
    }
    advance({ owner, intent, expectedSeq, next }: Transition): Outcome {
        return this.db
            .transaction((): Outcome => {
                const row = this.read(owner, intent);
                if ("fault" in row) {
                    return row;
                }
                const state = row.status.state;
                if (
                    row.seq !== expectedSeq ||
                    terminal(row) ||
                    !(
                        next.state === "stopped" ||
                        (state === "awaiting" && next.state === "queued") ||
                        (state === "queued" && next.state === "running") ||
                        (state === "running" && next.state === "done")
                    )
                ) {
                    return fail("conflict");
                }
                const now = this.now();
                const status: Status["status"] =
                    next.state !== "stopped" && now >= row.expiresMs ? { state: "stopped", fault: "timeout" } : next;
                const expiresMs =
                    status.state === "done" || status.state === "stopped"
                        ? now + limits.retrieval
                        : row.createdMs + kindLimits[row.operation].lifetime;
                return this.write({ ...row, status, expiresMs, seq: row.seq + 1 });
            })
            .immediate();
    }
    recover() {
        this.db
            .transaction(() => {
                this.db.run("DELETE FROM compute_receipts WHERE forget<=?", [this.now()]);
                for (const r of this.rows()) {
                    if (!terminal(r)) {
                        this.advance({ ...r, expectedSeq: r.seq, next: { state: "stopped", fault: "unknown" } });
                    }
                }
            })
            .immediate();
    }
}
export function openLedger(db: Database, now: () => number = Date.now) {
    return new Ledger(db, now);
}
