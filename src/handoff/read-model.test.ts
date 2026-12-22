import { describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { attachmentFilePath } from "./attachments";
import { executeHandoffActions, getHandoff, postHandoff } from "./executor";
import { generateEventUid } from "./ids";
import * as logStore from "./log-store";
import { appendHandoffEvents, handoffLogDir } from "./log-store";
import {
    applyHandoffBatch,
    catchUpHandoffs,
    flushHandoffCopies,
    getHandoffById,
    listHandoffEvents,
    listHandoffRows,
    openHandoffModel,
    rebuildHandoffModel,
} from "./read-model";
import { byFor, freshEnv } from "./test-utils";
import type { Handoff, HandoffEvent } from "./types";

const A = byFor("session-a", "poster-a");
const B = byFor("session-b", "worker-b");

function addTasksEvent(id: string, texts: string[], explicitId?: string): HandoffEvent {
    return {
        ev: "add_tasks",
        ts: new Date().toISOString(),
        uid: generateEventUid(),
        id,
        by: A,
        tasks: texts.map((text) => (explicitId !== undefined ? { id: explicitId, text } : { text })),
    };
}

describe("CAS fold idempotency (§8.9a)", () => {
    test("a batch folded by a racing process is skipped by the stale one — no double apply", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        const id = posted.handoff.id;

        // Delta event appended but not yet folded.
        const event = addTasksEvent(id, ["delta task"]);
        const [file] = appendHandoffEvents([event], env.base);
        const size = statSync(file).size;

        const db1 = openHandoffModel(env.dbPath);
        const db2 = openHandoffModel(env.dbPath);

        try {
            // Since P6 the store holds the post before the log copy, so no fold may have read this file yet.
            const prev =
                (
                    db1.query("SELECT byte_offset FROM handoff_ingest_offsets WHERE file = ?").get(file) as {
                        byte_offset: number;
                    } | null
                )?.byte_offset ?? 0;

            // Process 1 folds the batch first.
            catchUpHandoffs(db1, env.base);
            expect(getHandoffById(db1, id)?.tasks).toHaveLength(2);

            // Process 2 read `prev` OUTSIDE its tx before process 1 committed —
            // the CAS re-read inside the tx must skip the whole batch.
            const applied = applyHandoffBatch({
                db: db2,
                file,
                prevOffset: prev,
                events: [event],
                consumed: size - prev,
                base: env.base,
            });
            expect(applied).toBe(false);
            expect(getHandoffById(db2, id)?.tasks).toHaveLength(2);
        } finally {
            db1.close();
            db2.close();
        }
    });

    test("concurrent auto-id add_tasks fold to distinct ids; explicit collision rejected (§8.9b)", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        const id = posted.handoff.id;

        appendHandoffEvents([addTasksEvent(id, ["from p1"]), addTasksEvent(id, ["from p2"])], env.base);
        const db = openHandoffModel(env.dbPath);

        try {
            catchUpHandoffs(db, env.base);
            const tasks = getHandoffById(db, id)?.tasks ?? [];
            expect(tasks.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);

            appendHandoffEvents(
                [addTasksEvent(id, ["explicit t9"], "t9"), addTasksEvent(id, ["colliding t9"], "t9")],
                env.base
            );
            catchUpHandoffs(db, env.base);
            const after = getHandoffById(db, id)?.tasks ?? [];
            expect(after.map((t) => t.id)).toEqual(["t1", "t2", "t3", "t9"]);
        } finally {
            db.close();
        }
    });
});

describe("rebuild (§8.11)", () => {
    test("drop + re-fold deep-equals the incrementally folded state", () => {
        const env = freshEnv();
        const posted = postHandoff(
            { title: "T", description: "body", tasks: [{ text: "one" }, { text: "two" }], refs: ["src/x.ts"] },
            env.depsFor(A)
        );
        getHandoff({ id: posted.handoff.id, claim: true }, env.depsFor(B));
        executeHandoffActions(
            {
                id: posted.handoff.id,
                actions: [
                    { action: "check_task", taskId: "t1", proof: { answer: "done", commitIds: ["abc"] } },
                    { action: "deny_task", taskId: "t2", reason: "wontfix" },
                    { action: "comment", text: "note" },
                    "finish_handoff",
                ],
            },
            env.depsFor(B)
        );
        postHandoff({ title: "second", tasks: [{ text: "x" }] }, env.depsFor(B));

        const db = openHandoffModel(env.dbPath);

        try {
            catchUpHandoffs(db, env.base);
            const before = normalize(listHandoffRows(db));
            rebuildHandoffModel(db, env.base);
            const after = normalize(listHandoffRows(db));
            expect(after).toEqual(before);
        } finally {
            db.close();
        }
    });
});

function normalize(rows: Handoff[]): unknown {
    return SafeJSON.parse(
        SafeJSON.stringify(
            rows
                .map((h) => ({
                    ...h,
                    claimedBy: [...h.claimedBy].sort((a, b) => a.claimedAt.localeCompare(b.claimedAt)),
                    tasks: [...h.tasks].sort((a, b) => a.id.localeCompare(b.id)),
                }))
                .sort((a, b) => a.id.localeCompare(b.id)),
            { strict: true }
        ),
        { strict: true }
    );
}

test("rebuild keeps an uncopied write and a legacy append that arrived after the native post", () => {
    const env = freshEnv();
    const posted = postHandoff({ title: "Fixture", tasks: [{ text: "one" }] }, env.depsFor(A));
    const id = posted.handoff.id;
    const db = openHandoffModel(env.dbPath);
    try {
        db.run("UPDATE handoff_transition SET copy_until = 0");
        executeHandoffActions({ id, actions: [{ action: "add_tasks", tasks: [{ text: "two" }] }] }, env.depsFor(A));
        appendHandoffEvents([addTasksEvent(id, ["three"])], env.base);

        rebuildHandoffModel(db, env.base);
        expect(getHandoffById(db, id)?.tasks.map(({ id, text }) => [id, text])).toEqual([
            ["t1", "one"],
            ["t2", "two"],
            ["t3", "three"],
        ]);
    } finally {
        db.close();
    }
});

describe("duplicate post ids (§6.1 rule 5)", () => {
    test("first wins; second post never clobbers", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "original", tasks: [{ text: "one" }] }, env.depsFor(A));
        const dupe: HandoffEvent = {
            ev: "post",
            ts: new Date().toISOString(),
            uid: generateEventUid(),
            id: posted.handoff.id,
            editId: "he_stolen00",
            title: "clobber attempt",
            tasks: [{ text: "evil" }],
            by: B,
        };
        appendHandoffEvents([dupe], env.base);

        const db = openHandoffModel(env.dbPath);

        try {
            catchUpHandoffs(db, env.base);
            const h = getHandoffById(db, posted.handoff.id);
            expect(h?.title).toBe("original");
            expect(h?.editId).toBe(posted.editId);
        } finally {
            db.close();
        }
    });
});

describe("attachment resilience (§8.16b rebuild slice)", () => {
    test("deleted file folds with missing: true after rebuild; nothing crashes", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        const shot = join(env.base, "..", "shot.png");
        writeFileSync(shot, new Uint8Array([1, 2, 3]));

        const res = executeHandoffActions(
            { id: posted.handoff.id, actions: [{ action: "attach_file", path: shot }] },
            env.depsFor(A)
        );
        const attachmentId = res.results[0].attachmentId;
        expect(attachmentId).toBeDefined();
        expect(res.handoff.attachments[0].missing).toBeUndefined();

        rmSync(attachmentFilePath(posted.handoff.id, attachmentId as string, "shot.png", env.base));

        const db = openHandoffModel(env.dbPath);

        try {
            rebuildHandoffModel(db, env.base);
            const h = getHandoffById(db, posted.handoff.id);
            expect(h?.attachments[0].missing).toBe(true);
        } finally {
            db.close();
        }
    });
});

describe("log layout", () => {
    test("events land in day-stamped jsonl under the handoff dir", () => {
        const env = freshEnv();
        postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        const files = readdirSync(handoffLogDir(env.base)).filter((f) => f.endsWith(".jsonl"));
        expect(files).toHaveLength(1);
        expect(files[0]).toMatch(/^\d{4}-\d{2}-\d{2}\.jsonl$/);
    });
});

describe("handoff_events read-model (G1/G3)", () => {
    test("a rejected action is marked failed in the trace, not shown as if it happened", () => {
        // The exact 2026-08-29 shape: an agent with no sessionId tries to claim
        // and check a task. Both are refused, both are journaled, and the trace
        // has to say so — otherwise it reads as though the work was recorded.
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        const anonymous = byFor(null);

        const res = executeHandoffActions(
            {
                id: posted.handoff.id,
                actions: [{ action: "claim" }, { action: "check_task", taskId: "t1", proof: { answer: "did it" } }],
            },
            env.depsFor(anonymous)
        );
        expect(res.results.every((r) => r.ok === false)).toBe(true);

        const db = openHandoffModel(env.dbPath);

        try {
            catchUpHandoffs(db, env.base);
            const { events } = listHandoffEvents({ db, handoffId: posted.handoff.id });

            const claim = events.find((e) => e.ev === "claim");
            expect(claim?.outcome?.applied).toBe(false);
            expect(claim?.outcome?.error).toContain("no sessionId");

            const check = events.find((e) => e.ev === "check_task");
            expect(check?.outcome?.applied).toBe(false);

            // The accepted event carries the same field, saying it landed.
            expect(events.find((e) => e.ev === "post")?.outcome?.applied).toBe(true);

            // And the state agrees with the trace: nothing was claimed or checked.
            const handoff = getHandoffById(db, posted.handoff.id);
            expect(handoff?.claimedBy).toHaveLength(0);
            expect(handoff?.tasks[0].checked).toBe(false);
        } finally {
            db.close();
        }
    });

    test("events land on ingest, uid-idempotent, payloads never contain editId", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        const db = openHandoffModel(env.dbPath);

        try {
            catchUpHandoffs(db, env.base);
            const { events, total } = listHandoffEvents({ db, handoffId: posted.handoff.id });
            expect(total).toBeGreaterThanOrEqual(1);
            expect(events.some((e) => e.ev === "post")).toBe(true);

            for (const event of events) {
                expect("editId" in event).toBe(false);
                const raw = SafeJSON.stringify(event, { strict: true });
                expect(raw.includes('"editId"')).toBe(false);
            }

            const postRow = db
                .query("SELECT payload FROM handoff_events WHERE handoff_id = ? AND ev = 'post'")
                .get(posted.handoff.id) as { payload: string };
            expect(postRow.payload.includes('"editId"')).toBe(false);

            // Double-apply same batch via CAS-skipped path leaves uid count stable.
            const countBefore = (
                db.query("SELECT COUNT(*) AS n FROM handoff_events WHERE handoff_id = ?").get(posted.handoff.id) as {
                    n: number;
                }
            ).n;
            catchUpHandoffs(db, env.base);
            const countAfter = (
                db.query("SELECT COUNT(*) AS n FROM handoff_events WHERE handoff_id = ?").get(posted.handoff.id) as {
                    n: number;
                }
            ).n;
            expect(countAfter).toBe(countBefore);
        } finally {
            db.close();
        }
    });

    test("rebuild produces identical handoff_events content", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }, { text: "two" }] }, env.depsFor(A));
        getHandoff({ id: posted.handoff.id, claim: true }, env.depsFor(B));
        executeHandoffActions(
            {
                id: posted.handoff.id,
                actions: [
                    { action: "check_task", taskId: "t1", proof: { answer: "done" } },
                    { action: "comment", text: "note" },
                ],
            },
            env.depsFor(B)
        );

        const db = openHandoffModel(env.dbPath);

        try {
            catchUpHandoffs(db, env.base);
            const before = (
                db.query("SELECT uid, handoff_id, ts, ev, payload FROM handoff_events ORDER BY uid").all() as {
                    uid: string;
                    handoff_id: string;
                    ts: string;
                    ev: string;
                    payload: string;
                }[]
            ).map((r) => ({ ...r }));
            rebuildHandoffModel(db, env.base);
            const after = (
                db.query("SELECT uid, handoff_id, ts, ev, payload FROM handoff_events ORDER BY uid").all() as {
                    uid: string;
                    handoff_id: string;
                    ts: string;
                    ev: string;
                    payload: string;
                }[]
            ).map((r) => ({ ...r }));
            expect(after).toEqual(before);

            for (const row of after) {
                expect(row.payload.includes('"editId"')).toBe(false);
            }
        } finally {
            db.close();
        }
    });
});

describe("the work store writes first (P6)", () => {
    test("a write commits to the store even when its log copy fails; the queued copy drains on the next flush", () => {
        const env = freshEnv();
        const append = spyOn(logStore, "appendHandoffEvents").mockImplementation(() => {
            throw new Error("disk full");
        });
        let id: string;

        try {
            id = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A)).handoff.id;
        } finally {
            append.mockRestore();
        }

        const db = openHandoffModel(env.dbPath);
        const queued = () =>
            db.query("SELECT COUNT(*) AS n FROM handoff_replay WHERE copy_to IS NOT NULL").get() as { n: number };

        try {
            expect(getHandoffById(db, id)?.tasks.map((t) => t.id)).toEqual(["t1"]);
            expect(queued().n).toBeGreaterThan(0);
            flushHandoffCopies(db);
            expect(queued().n).toBe(0);
            // The queue is empty because the events reached the log, not because they were dropped.
            const logged = readdirSync(handoffLogDir(env.base), { recursive: true, withFileTypes: true })
                .filter((entry) => entry.isFile())
                .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
                .join("");
            expect(logged).toContain(id);
        } finally {
            db.close();
        }
    });

    test("a write lands in the store before the log copy; the copy folds nothing twice; a rebuild from the log agrees", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        const id = posted.handoff.id;
        executeHandoffActions({ id, actions: [{ action: "add_tasks", tasks: [{ text: "two" }] }] }, env.depsFor(A));

        const db = openHandoffModel(env.dbPath);

        try {
            expect(getHandoffById(db, id)?.tasks.map((t) => t.id)).toEqual(["t1", "t2"]);
            // The log copy of the same events must not add the auto-id task a second time.
            catchUpHandoffs(db, env.base);
            expect(getHandoffById(db, id)?.tasks.map((t) => t.id)).toEqual(["t1", "t2"]);
            expect(db.query("SELECT COUNT(*) AS n FROM items WHERE id LIKE ?").get(`${id}%`)).toEqual({ n: 3 });

            rebuildHandoffModel(db, env.base);
            expect(getHandoffById(db, id)?.tasks.map((t) => t.text)).toEqual(["one", "two"]);
        } finally {
            db.close();
        }
    });
});
