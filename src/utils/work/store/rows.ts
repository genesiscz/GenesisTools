import type { Database } from "bun:sqlite";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Pairing } from "../connectors/types";
import type { Change, ChangeKind, ChangeOrigin, ContextStamp } from "../model/change";
import type { Actor, Claim, Item, ItemFields, ItemId, Pointer, Reference, WorkerStamp } from "../model/item";
import { asItemId } from "../model/item";
import type { ItemState, ItemType, RefKind, Severity } from "../model/vocab";
import { ORIGIN_ALSO_SQL, ORIGIN_KEY_SQL } from "./schema";

export interface ItemRow {
    id: string;
    type: string;
    state: string;
    project: string;
    rev: number;
    title: string;
    body: string | null;
    acceptance: string | null;
    severity: string | null;
    for_who: string | null;
    tags: string;
    fields: string;
    worker: string | null;
    created_by: string;
    created_ts: string;
    updated_ts: string;
    closed_ts: string | null;
    rank?: string | null;
}

function parse<T>(text: string): T {
    return SafeJSON.parse(text) as T;
}

export function rowToItem(row: ItemRow): Item {
    const item: Item = {
        id: asItemId(row.id),
        type: row.type as ItemType,
        state: row.state as ItemState,
        project: row.project,
        rev: row.rev,
        title: row.title,
        tags: parse<string[]>(row.tags),
        fields: parse<ItemFields>(row.fields),
        createdBy: parse<Actor>(row.created_by),
        createdTs: row.created_ts,
        updatedTs: row.updated_ts,
    };

    if (row.body !== null) {
        item.body = row.body;
    }

    if (row.acceptance !== null) {
        item.acceptance = row.acceptance;
    }

    if (row.severity !== null) {
        item.severity = row.severity as Severity;
    }

    if (row.for_who !== null) {
        item.for = row.for_who;
    }

    if (row.worker !== null) {
        item.worker = parse<WorkerStamp>(row.worker);
    }

    if (row.closed_ts !== null) {
        item.closedTs = row.closed_ts;
    }

    if (row.rank !== null && row.rank !== undefined) {
        item.rank = row.rank;
    }

    return item;
}

interface RefRow {
    from_id: string;
    kind: string;
    to_id: string;
    slot: string | null;
    by: string;
    ts: string;
}

export function rowToRef(row: RefRow): Reference {
    const ref: Reference = {
        from: asItemId(row.from_id),
        kind: row.kind as RefKind,
        to: asItemId(row.to_id),
        by: parse<WorkerStamp>(row.by),
        ts: row.ts,
    };

    if (row.slot !== null) {
        ref.slot = row.slot;
    }

    return ref;
}

interface ChangeRow {
    seq: number;
    ts: string;
    item: string;
    actor: string;
    kind: string;
    payload: string;
    origin: string;
    request: string | null;
    stamp: string | null;
}

export function rowToChange(row: ChangeRow): Change {
    const change: Change = {
        seq: row.seq,
        v: 1,
        ts: row.ts,
        item: asItemId(row.item),
        actor: parse<Actor>(row.actor),
        kind: row.kind as ChangeKind,
        payload: parse<unknown>(row.payload),
        origin: parse<ChangeOrigin>(row.origin),
    };

    if (row.request !== null) {
        change.request = row.request;
    }

    if (row.stamp !== null) {
        change.stamp = parse<ContextStamp>(row.stamp);
    }

    return change;
}

const CHANGE_COLUMNS = "seq, ts, item, actor, kind, payload, origin, request, stamp";

export function selectItem(db: Database, id: string): Item | null {
    const row = db.query<ItemRow, [string]>("SELECT * FROM items WHERE id = ?").get(id);
    return row === null ? null : rowToItem(row);
}

/**
 * Did somebody take the item up, and nobody took that back? The journal says it: the item moved into a state of open work
 * after it was last spotted. The state cannot say it, because a finish takes a spotted item to done or fixed in one move.
 * A move that a connector wrote is the outside state, not somebody's yes.
 */
export function selectAccepted(db: Database, item: string): boolean {
    const last = db
        .query<{ state: string }, [string]>(
            `SELECT json_extract(payload, '$.to') AS state FROM changes
             WHERE item = ? AND kind = 'moved' AND json_extract(origin, '$.via') <> 'connector'
             AND json_extract(payload, '$.to') IN ('spotted', 'open', 'active', 'reopened') ORDER BY seq DESC LIMIT 1`
        )
        .get(item);
    return last !== null && last.state !== "spotted";
}

/**
 * An integration filed it and nobody accepted it, whatever its state is now: its title is still what somebody outside
 * wrote, and it stays on this Mac. The sender, the place and the quote are outside text also after the accept.
 */
export function foundUnaccepted(db: Database, id: string, found: boolean): boolean {
    return found && !selectAccepted(db, id);
}

/** The item with this origin key, through the unique index; else the one that names it among its other keys. */
export function selectItemOfOrigin(db: Database, key: string): ItemId | null {
    const row =
        db.query<{ id: string }, [string]>(`SELECT id FROM items WHERE ${ORIGIN_KEY_SQL} = ?`).get(key) ??
        db
            .query<{ id: string }, [string]>(
                `SELECT id FROM items WHERE ${ORIGIN_ALSO_SQL} IS NOT NULL
                 AND EXISTS (SELECT 1 FROM json_each(${ORIGIN_ALSO_SQL}) AS other WHERE other.value = ?)`
            )
            .get(key);
    return row === null ? null : asItemId(row.id);
}

export function journalHead(db: Database): number {
    return db.query<{ seq: number }, []>("SELECT COALESCE(MAX(seq), 0) AS seq FROM changes").get()?.seq ?? 0;
}

/** The highest rank of the store, or null in an empty one. */
export function selectLastRank(db: Database): string | null {
    return db.query<{ rank: string | null }, []>("SELECT MAX(rank) AS rank FROM items").get()?.rank ?? null;
}

/** The nearest rank on one side of a rank, over every item: the manual order is one key space. */
export function selectRankNear(db: Database, rank: string, side: "below" | "above"): string | null {
    const sql =
        side === "below"
            ? "SELECT MAX(rank) AS rank FROM items WHERE rank < ?"
            : "SELECT MIN(rank) AS rank FROM items WHERE rank > ?";
    return db.query<{ rank: string | null }, [string]>(sql).get(rank)?.rank ?? null;
}

/** The ranked items from a rank on, that rank included, nearest first. */
export function selectRanksFrom(
    db: Database,
    ask: { rank: string; side: "below" | "above"; limit: number }
): { id: ItemId; rank: string }[] {
    const sql =
        ask.side === "below"
            ? "SELECT id, rank FROM items WHERE rank <= ? ORDER BY rank DESC LIMIT ?"
            : "SELECT id, rank FROM items WHERE rank >= ? ORDER BY rank LIMIT ?";
    return db.query<{ id: ItemId; rank: string }, [string, number]>(sql).all(ask.rank, ask.limit);
}

/** The items a write touched since a journal position. A new place in the order touches nothing a connector sends. */
export function itemsChangedAfter(db: Database, seq: number): Item[] {
    return db
        .query<ItemRow, [number]>(
            "SELECT * FROM items WHERE id IN (SELECT item FROM changes WHERE seq > ? AND kind <> 'ranked')"
        )
        .all(seq)
        .map(rowToItem);
}

export function selectRefsFrom(db: Database, id: string): Reference[] {
    return db
        .query<RefRow, [string]>("SELECT from_id, kind, to_id, slot, by, ts FROM refs WHERE from_id = ? ORDER BY id")
        .all(id)
        .map(rowToRef);
}

export function selectRefsTo(db: Database, id: string): Reference[] {
    return db
        .query<RefRow, [string]>("SELECT from_id, kind, to_id, slot, by, ts FROM refs WHERE to_id = ? ORDER BY id")
        .all(id)
        .map(rowToRef);
}

export function selectMemberBySlot(db: Database, handoff: string, slot: string): string | null {
    const row = db
        .query<{ to_id: string }, [string, string]>(
            "SELECT to_id FROM refs WHERE kind = 'member' AND from_id = ? AND slot = ?"
        )
        .get(handoff, slot);
    return row?.to_id ?? null;
}

export function selectChanges(db: Database, item: string, limit = 500): Change[] {
    return db
        .query<ChangeRow, [string, number]>(
            `SELECT ${CHANGE_COLUMNS} FROM changes WHERE item = ? ORDER BY seq DESC LIMIT ?`
        )
        .all(item, limit)
        .map(rowToChange)
        .reverse();
}

/**
 * The newest finish of one item that a real actor made (not the legacy import), in one indexed read: a move to done,
 * or a move to fixed (waits for the owner). The owner's confirm of a fixed item is no finish: the agent stays the one.
 */
export function selectLatestFinish(db: Database, item: string): Change | null {
    const row = db
        .query<ChangeRow, [string]>(
            `SELECT ${CHANGE_COLUMNS} FROM changes WHERE item = ? AND kind = 'moved'
             AND (json_extract(payload, '$.to') = 'fixed'
                  OR (json_extract(payload, '$.to') = 'done' AND COALESCE(json_extract(payload, '$.from'), '') <> 'fixed'))
             AND json_extract(actor, '$.kind') <> 'legacy'
             ORDER BY seq DESC LIMIT 1`
        )
        .get(item);
    return row ? rowToChange(row) : null;
}

export function selectChangesAfter(db: Database, seq: number, limit: number): Change[] {
    return db
        .query<ChangeRow, [number, number]>(`SELECT ${CHANGE_COLUMNS} FROM changes WHERE seq > ? ORDER BY seq LIMIT ?`)
        .all(seq, limit)
        .map(rowToChange);
}

export function selectPointers(db: Database, item: string): Pointer[] {
    return db
        .query<{ kind: string; target: string; meta: string | null }, [string]>(
            "SELECT kind, target, meta FROM pointers WHERE item = ? ORDER BY ts"
        )
        .all(item)
        .map((row) => {
            const pointer: Pointer = { kind: row.kind, target: row.target };

            if (row.meta !== null) {
                pointer.meta = parse<Record<string, string>>(row.meta);
            }

            return pointer;
        });
}

export function selectClaims(db: Database, where: { item?: string; sessionIds?: string[]; active?: boolean }): Claim[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (where.item !== undefined) {
        clauses.push("item = ?");
        params.push(where.item);
    }

    if (where.sessionIds !== undefined) {
        if (where.sessionIds.length === 0) {
            return [];
        }

        clauses.push(`session_id IN (${where.sessionIds.map(() => "?").join(", ")})`);
        params.push(...where.sessionIds);
    }

    if (where.active !== undefined) {
        clauses.push("active = ?");
        params.push(where.active ? 1 : 0);
    }

    const sql = `SELECT item, by, ts, active FROM claims${clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : ""} ORDER BY ts`;
    return db
        .query<{ item: string; by: string; ts: string; active: number }, (string | number)[]>(sql)
        .all(...params)
        .map((row) => ({
            item: asItemId(row.item),
            by: parse<WorkerStamp>(row.by),
            ts: row.ts,
            active: row.active === 1,
        }));
}

export function toItemIds(values: string[]): ItemId[] {
    return values.map(asItemId);
}

interface PairingRow {
    item: string;
    connector: string;
    remote_key: string;
    born: string;
    origin: string;
    state: string;
    updated_ts: string;
}

export function selectPairings(
    db: Database,
    where: { item?: string; connector?: string; state?: string; remoteKey?: string; project?: string } = {}
): Pairing[] {
    const clauses: string[] = [];
    const params: string[] = [];

    for (const [column, value] of [
        ["item", where.item],
        ["connector", where.connector],
        ["state", where.state],
        ["remote_key", where.remoteKey],
    ] as const) {
        if (value !== undefined) {
            clauses.push(`${column} = ?`);
            params.push(value);
        }
    }

    if (where.project !== undefined) {
        clauses.push("item IN (SELECT id FROM items WHERE project = ?)");
        params.push(where.project);
    }

    return db
        .query<PairingRow, string[]>(
            `SELECT * FROM pairings${clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : ""} ORDER BY updated_ts`
        )
        .all(...params)
        .map((row) => {
            const origin = parse<{
                facts: Pairing["origin"];
                note?: string;
                sent?: Pairing["sent"];
                madeLinks?: Pairing["madeLinks"];
            }>(row.origin);
            return {
                item: asItemId(row.item),
                connector: row.connector,
                remoteKey: row.remote_key,
                born: row.born as Pairing["born"],
                origin: origin.facts,
                state: row.state as Pairing["state"],
                updatedTs: row.updated_ts,
                ...(origin.note !== undefined ? { note: origin.note } : {}),
                ...(origin.sent !== undefined ? { sent: origin.sent } : {}),
                // A row written before the field holds no links: none of them is deleted by a later push.
                ...(origin.madeLinks !== undefined ? { madeLinks: origin.madeLinks } : {}),
            };
        });
}
