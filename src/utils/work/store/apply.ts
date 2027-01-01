import type { Database } from "bun:sqlite";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Change, NewChange } from "../model/change";
import { mergeFields, stampOf } from "../model/item";
import type {
    CreatedPayload,
    EditedPayload,
    ItemPatch,
    LinkPayload,
    MovedPayload,
    PairedPayload,
    PointedPayload,
    RankedPayload,
    ReleasedPayload,
    TriggeredPayload,
    UnpairedPayload,
    UnpointedPayload,
} from "../model/payloads";
import { rankBetween } from "../model/rank";
import { tagsForState } from "../model/vocab";
import { selectItem, selectLastRank } from "./rows";
import { claimKeyOf } from "./view";

function json(value: unknown): string {
    return SafeJSON.stringify(value, { strict: true });
}

/** States after which an item counts as closed. */
const CLOSED = new Set(["done", "dropped"]);

function bump(db: Database, change: NewChange): void {
    db.run("UPDATE items SET rev = rev + 1, updated_ts = ? WHERE id = ?", [change.ts, change.item]);
}

function syncFts(db: Database, id: string): void {
    db.run("DELETE FROM items_fts WHERE id = ?", [id]);
    db.run("INSERT INTO items_fts (id, title, body) SELECT id, title, COALESCE(body, '') FROM items WHERE id = ?", [
        id,
    ]);
}

function applyCreated(db: Database, change: NewChange): void {
    const p = change.payload as CreatedPayload;

    if (selectItem(db, change.item) !== null) {
        throw new Error(`work store: item ${change.item} already exists`);
    }

    db.run(
        `INSERT INTO items (id, type, state, project, rev, title, body, acceptance, severity, for_who, tags, fields,
                            worker, created_by, created_ts, updated_ts, closed_ts, rank)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        [
            change.item,
            p.type,
            p.state,
            p.project,
            p.title,
            p.body ?? null,
            p.acceptance ?? null,
            p.severity ?? null,
            p.for ?? null,
            json(tagsForState(p.tags, p.state)),
            json(p.fields),
            json(change.actor),
            change.ts,
            change.ts,
            CLOSED.has(p.state) ? change.ts : null,
            // A new item goes to the end of the one manual order.
            rankBetween(selectLastRank(db) ?? undefined, undefined),
        ]
    );
    syncFts(db, change.item);
}

const PATCH_COLUMNS: Record<string, string> = {
    type: "type",
    title: "title",
    body: "body",
    acceptance: "acceptance",
    severity: "severity",
    for: "for_who",
    project: "project",
};

/** The patch of an `edited` change, and the one a `triggered` change carries. */
function applyPatch(db: Database, change: NewChange, set: ItemPatch): void {
    const item = selectItem(db, change.item);

    if (item === null) {
        throw new Error(`work store: edit of a missing item ${change.item}`);
    }

    for (const [key, column] of Object.entries(PATCH_COLUMNS)) {
        const value = (set as Record<string, unknown>)[key];

        if (value !== undefined) {
            db.run(`UPDATE items SET ${column} = ? WHERE id = ?`, [value as string | null, change.item]);
        }
    }

    if (set.tags !== undefined) {
        // A tag that a state gives follows the state, also against a list that names it or leaves it out.
        db.run("UPDATE items SET tags = ? WHERE id = ?", [json(tagsForState(set.tags, item.state)), change.item]);
    }

    if (set.fields !== undefined) {
        db.run("UPDATE items SET fields = ? WHERE id = ?", [json(mergeFields(item.fields, set.fields)), change.item]);
    }

    syncFts(db, change.item);
}

function applyMoved(db: Database, change: NewChange): void {
    const p = change.payload as MovedPayload;
    const tags = selectItem(db, change.item)?.tags ?? [];
    db.run("UPDATE items SET state = ?, closed_ts = ?, tags = ? WHERE id = ?", [
        p.to,
        CLOSED.has(p.to) ? change.ts : null,
        json(tagsForState(tags, p.to)),
        change.item,
    ]);

    // The session that did the work is the worker: a finish that waits for the owner names the agent, and the
    // owner's confirm of it keeps that agent. An event or a tracker that ends an item did no work.
    const finished = p.to === "fixed" || (p.to === "done" && p.from !== "fixed");

    if (finished && change.actor.kind !== "legacy" && change.actor.kind !== "connector") {
        db.run("UPDATE items SET worker = ? WHERE id = ?", [json(stampOf(change.actor)), change.item]);
    }
}

function applyClaim(db: Database, change: NewChange, active: boolean): void {
    const ended = active ? undefined : (change.payload as ReleasedPayload | undefined)?.sessions;

    // The owner's release ends the claims it names, not a claim of its own.
    if (ended !== undefined) {
        for (const session of ended) {
            db.run("UPDATE claims SET ts = ?, active = 0 WHERE item = ? AND session_id = ?", [
                change.ts,
                change.item,
                session,
            ]);
        }

        return;
    }

    const session = claimKeyOf(change.actor);
    db.run(
        `INSERT INTO claims (item, session_id, by, ts, active) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (item, session_id) DO UPDATE SET by = excluded.by, ts = excluded.ts, active = excluded.active`,
        [change.item, session, json(stampOf(change.actor)), change.ts, active ? 1 : 0]
    );

    if (active) {
        db.run("UPDATE items SET worker = ? WHERE id = ?", [json(stampOf(change.actor)), change.item]);
    }
}

function applyLinked(db: Database, change: NewChange): void {
    const p = change.payload as LinkPayload;
    db.run("INSERT INTO refs (from_id, kind, to_id, slot, by, ts) VALUES (?, ?, ?, ?, ?, ?)", [
        change.item,
        p.kind,
        p.to,
        p.slot ?? null,
        json(stampOf(change.actor)),
        change.ts,
    ]);
}

function applyUnlinked(db: Database, change: NewChange): void {
    const p = change.payload as LinkPayload;

    if (p.slot !== undefined) {
        db.run("DELETE FROM refs WHERE from_id = ? AND kind = ? AND to_id = ? AND slot = ?", [
            change.item,
            p.kind,
            p.to,
            p.slot,
        ]);
        return;
    }

    db.run("DELETE FROM refs WHERE from_id = ? AND kind = ? AND to_id = ?", [change.item, p.kind, p.to]);
}

function applyPointed(db: Database, change: NewChange): void {
    const { pointer } = change.payload as PointedPayload;
    db.run(
        `INSERT INTO pointers (item, kind, target, meta, ts) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (item, kind, target) DO UPDATE SET meta = excluded.meta`,
        [change.item, pointer.kind, pointer.target, pointer.meta ? json(pointer.meta) : null, change.ts]
    );
}

function applyPaired(db: Database, change: NewChange): void {
    const { pairing } = change.payload as PairedPayload;
    db.run(
        `INSERT INTO pairings (item, connector, remote_key, born, origin, state, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (item, connector) DO UPDATE SET remote_key = excluded.remote_key, born = excluded.born,
             origin = excluded.origin, state = excluded.state, updated_ts = excluded.updated_ts`,
        [
            change.item,
            pairing.connector,
            pairing.remoteKey,
            pairing.born,
            json({
                facts: pairing.origin,
                ...(pairing.note !== undefined ? { note: pairing.note } : {}),
                ...(pairing.sent !== undefined ? { sent: pairing.sent } : {}),
                ...(pairing.madeLinks !== undefined ? { madeLinks: pairing.madeLinks } : {}),
            }),
            pairing.state,
            change.ts,
        ]
    );
}

/**
 * The only code that changes item rows. It writes the journal entry and its effect in the caller's transaction, so
 * a row and its history never disagree.
 */
export function applyChange(db: Database, change: NewChange): Change {
    switch (change.kind) {
        case "created":
            applyCreated(db, change);
            break;
        case "edited":
            applyPatch(db, change, (change.payload as EditedPayload).set);
            break;
        case "triggered":
            applyPatch(db, change, (change.payload as TriggeredPayload).set);
            break;
        case "moved":
            applyMoved(db, change);
            break;
        case "claimed":
            applyClaim(db, change, true);
            break;
        case "released":
            applyClaim(db, change, false);
            break;
        case "linked":
            applyLinked(db, change);
            break;
        case "unlinked":
            applyUnlinked(db, change);
            break;
        case "pointed":
            applyPointed(db, change);
            break;
        case "unpointed": {
            const { pointer } = change.payload as UnpointedPayload;
            db.run("DELETE FROM pointers WHERE item = ? AND kind = ? AND target = ?", [
                change.item,
                pointer.kind,
                pointer.target,
            ]);
            break;
        }
        case "paired":
            applyPaired(db, change);
            break;
        case "unpaired":
            db.run("DELETE FROM pairings WHERE item = ? AND connector = ?", [
                change.item,
                (change.payload as UnpairedPayload).connector,
            ]);
            break;
        case "ranked":
            db.run("UPDATE items SET rank = ? WHERE id = ?", [(change.payload as RankedPayload).rank, change.item]);
            break;
        case "commented":
        case "comment-edited":
        case "comment-deleted":
        case "proof-edited":
        case "logged":
        case "delivered":
        // A reminder (w_q6oyrv10) changes nothing on the item.
        case "reminded":
            break;
        default: {
            const unknown: never = change.kind;
            throw new Error(`work store: no apply for the change kind ${String(unknown)}`);
        }
    }

    // A new place in the order is no edit: the revision and the update time stay. Nor is a reminder, so an editor's
    // --if-rev still holds after one.
    if (change.kind !== "created" && change.kind !== "ranked" && change.kind !== "reminded") {
        bump(db, change);
    }

    const result = db.run(
        `INSERT INTO changes (v, ts, item, actor, kind, payload, origin, request, stamp)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            change.ts,
            change.item,
            json(change.actor),
            change.kind,
            json(change.payload ?? null),
            json(change.origin),
            change.request ?? null,
            change.stamp ? json(change.stamp) : null,
        ]
    );

    return { ...change, seq: Number(result.lastInsertRowid) };
}
