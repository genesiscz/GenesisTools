import type { Database } from "bun:sqlite";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Change } from "../model/change";
import type { Claim, Item, ItemId, Pointer, Reference } from "../model/item";
import { OPEN_STATES } from "../model/vocab";
import { localMinute } from "../snooze";
import {
    type ItemRow,
    rowToItem,
    selectChanges,
    selectClaims,
    selectItem,
    selectLastRank,
    selectMemberBySlot,
    selectPointers,
    selectRankNear,
    selectRanksFrom,
    selectRefsFrom,
    selectRefsTo,
} from "./rows";

export interface Membership {
    handoff: ItemId;
    slot: string;
}

export interface Resolved {
    item: Item;
    /** Set when the ref named a slot of a handoff ("h_x:t3"). */
    via?: Membership;
}

/** What `decide` may read. A plain interface, so a test can give a fake one. */
export interface StoreView {
    item(id: string): Item | null;
    resolve(ref: string): Resolved | null;
    refsFrom(id: string): Reference[];
    refsTo(id: string): Reference[];
    memberships(id: string): Membership[];
    parentOf(id: string): ItemId | null;
    claims(where: { item?: string; sessionIds?: string[]; active?: boolean }): Claim[];
    roleEvidence(id: string, self: string | null, lineage: readonly string[]): { worker: boolean; lead: boolean };
    changes(id: string): Change[];
    pointers(id: string): Pointer[];
    /** The highest rank of the store. */
    lastRank(): string | null;
    /** The nearest rank below or above one, over every item. */
    rankNear(rank: string, side: "below" | "above"): string | null;
    /** The ranked items from a rank on, that rank included, nearest first. */
    ranksFrom(rank: string, side: "below" | "above", limit: number): { id: ItemId; rank: string }[];
}

/** The order of the children of one parent and of the roots; a row with no rank comes last, oldest first. */
export const SIBLING_ORDER = "rank IS NULL, rank, created_ts, id";

/** "h_x:t5" → { handoff: "h_x", slot: "t5" }. */
export function splitSlotRef(ref: string): { handoff: string; slot: string } | null {
    const match = /^(h_[a-z0-9]+):([A-Za-z0-9_-]+)$/.exec(ref);
    return match ? { handoff: match[1], slot: match[2] } : null;
}

export function normalizeRef(ref: string): string {
    return ref.trim();
}

export function sqlView(db: Database): StoreView {
    const view: StoreView = {
        item: (id) => selectItem(db, id),
        resolve(raw) {
            const ref = normalizeRef(raw);
            const slotRef = splitSlotRef(ref);

            if (slotRef !== null) {
                const member = selectMemberBySlot(db, slotRef.handoff, slotRef.slot);
                const item = selectItem(db, member ?? ref);

                if (item === null) {
                    return null;
                }

                return {
                    item,
                    via: { handoff: slotRef.handoff as ItemId, slot: slotRef.slot },
                };
            }

            const direct = selectItem(db, ref);
            return direct === null ? null : { item: direct };
        },
        refsFrom: (id) => selectRefsFrom(db, id),
        refsTo: (id) => selectRefsTo(db, id),
        memberships: (id) =>
            selectRefsTo(db, id)
                .filter((ref) => ref.kind === "member" && ref.slot !== undefined)
                .map((ref) => ({ handoff: ref.from, slot: ref.slot as string })),
        parentOf: (id) => selectRefsFrom(db, id).find((ref) => ref.kind === "parent")?.to ?? null,
        claims: (where) => selectClaims(db, where),
        roleEvidence(id, self, lineage) {
            const evidence = db
                .query<{ worker: number; lead: number }, [string, string, string | null, string]>(`
                WITH RECURSIVE leads AS (SELECT value FROM json_each(?)),
                start(id) AS (VALUES (?)),
                ancestors(id) AS (
                    SELECT id FROM start
                    UNION
                    SELECT CASE r.kind WHEN 'member' THEN r.from_id ELSE r.to_id END
                    FROM ancestors a JOIN refs r ON
                        (r.kind = 'member' AND r.to_id = a.id)
                        OR (r.kind IN ('parent', 'spotted-in') AND r.from_id = a.id)
                    JOIN items i ON i.id = CASE r.kind WHEN 'member' THEN r.from_id ELSE r.to_id END
                    WHERE EXISTS (SELECT 1 FROM leads)
                )
                SELECT EXISTS (
                    SELECT 1 FROM claims c
                    WHERE c.session_id = ? AND c.active = 1
                      AND (c.item = start.id OR c.item IN (SELECT from_id FROM refs WHERE kind = 'member' AND to_id = start.id))
                ) AS worker,
                EXISTS (
                    SELECT 1 FROM ancestors a JOIN items i ON i.id = a.id
                    WHERE a.id <> ? AND (
                        json_extract(i.created_by, '$.sessionId') IN (SELECT value FROM leads)
                        OR EXISTS (
                            SELECT 1 FROM claims c WHERE c.item = a.id AND c.active = 1
                               AND c.session_id IN (SELECT value FROM leads)
                        )
                    )
                ) AS lead
                FROM start
            `)
                .get(SafeJSON.stringify(lineage), id, self, id);
            return { worker: evidence?.worker === 1, lead: evidence?.lead === 1 };
        },
        changes: (id) => selectChanges(db, id),
        pointers: (id) => selectPointers(db, id),
        lastRank: () => selectLastRank(db),
        rankNear: (rank, side) => selectRankNear(db, rank, side),
        ranksFrom: (rank, side, limit) => selectRanksFrom(db, { rank, side, limit }),
    };

    return view;
}

/** One way an item's last worker matches: a session, an owner at any surface, or nobody. */
export interface WorkerMatch {
    session?: string;
    kind?: "owner";
    none?: boolean;
}

/** One way an item's wait matches: any wait, no wait, or a who (without case). */
export interface WaitMatch {
    any?: true;
    none?: true;
    who?: string;
}

/** One way an item's assignee matches (w_vzmvwho2): any assignee, no assignee, or a who (without case). */
export interface AssigneeMatch {
    any?: true;
    none?: true;
    who?: string;
}

/** One way an item's creator matches: a session, or any actor of a kind (an owner, an agent). */
export interface CreatorMatch {
    session?: string;
    kind?: "owner" | "agent";
}

export interface ListFilter {
    project?: string;
    /** Any of these projects. */
    projects?: string[];
    states?: string[];
    types?: string[];
    severities?: string[];
    /** One tag, without case. */
    tag?: string;
    /** Tags without case: any of them (default), or all with `tagMode` all. */
    tags?: string[];
    tagMode?: "any" | "all";
    /** None of these tags. */
    notTags?: string[];
    /** Any of these workers. */
    workers?: WorkerMatch[];
    /** Open or reopened, unclaimed, not blocked by an open item, and no open item below it; false: the others. */
    ready?: boolean;
    /** An open item blocks it (a "blocks" link from it), or an outside blocker (fields.blockers); false: neither. */
    blocked?: boolean;
    /** Created at or after this time or day (ISO). */
    createdAfter?: string;
    /** Created before this time or day (ISO). */
    createdBefore?: string;
    /** Any of these creators. */
    creators?: CreatorMatch[];
    /** Any of these waits. */
    waiting?: WaitMatch[];
    /** The wait is for one of these (WAIT_KINDS). */
    waitingWhat?: string[];
    /** Any of these assignees (fields.assignee). */
    assignees?: AssigneeMatch[];
    /**
     * Snooze (w_5ijkz4x5): "hide" leaves out an item whose wait has an `until` still ahead, "only" keeps only those,
     * "show" (or absent) does not look. The list and outline handlers pass "hide" unless asked.
     */
    snoozed?: "hide" | "show" | "only";
    /** The local minute (YYYY-MM-DDTHH:mm) a snooze compares with; the real clock when absent. */
    localNow?: string;
    /** Old waits (w_uaw57n2p): the wait started at or before this time (ISO). */
    waitingSinceBefore?: string;
    ids?: string[];
    workerSession?: string;
    /** "owner": the last worker was an owner, at any surface. It is what "me" means for an owner, who has no session. */
    workerKind?: "owner";
    /** Only items with a connector pairing in one of these states. */
    pairingStates?: string[];
    limit?: number;
    after?: string;
    /** Words of the title or the body (each one a prefix), or a part of a ref. */
    q?: string;
    /**
     * "manual": the order of siblings (`SIBLING_ORDER`). "updated": the last change first. Absent: by creation, the only
     * order the `after` cursor pages.
     */
    order?: "manual" | "updated" | "due";
}

const OPEN_SQL = OPEN_STATES.map((state) => `'${state}'`).join(", ");
/** An open item blocks it. */
const BLOCKED_SQL = `EXISTS (SELECT 1 FROM refs b JOIN items s ON s.id = b.from_id
    WHERE b.kind = 'blocks' AND b.to_id = items.id AND s.state IN (${OPEN_SQL}))`;
/** Something outside the store blocks it (fields.blockers, w_v164gb6b). */
const OUTSIDE_BLOCKED_SQL = "COALESCE(json_array_length(items.fields, '$.blockers'), 0) > 0";
/** The item waits for someone (fields.waitingFor). */
const WAITING_SQL = "json_extract(items.fields, '$.waitingFor') IS NOT NULL";
/** Open or reopened, waits for nobody, unclaimed, not blocked (by an item or from outside), and no open child or member. */
const READY_SQL = `(items.state IN ('open', 'reopened')
    AND NOT ${WAITING_SQL}
    AND NOT ${BLOCKED_SQL}
    AND NOT ${OUTSIDE_BLOCKED_SQL}
    AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.item = items.id AND c.active = 1)
    AND NOT EXISTS (
        WITH RECURSIVE below(id) AS (
            VALUES (items.id)
            UNION
            SELECT k.from_id FROM refs k JOIN below ON k.to_id = below.id WHERE k.kind = 'parent'
            UNION
            SELECT m.to_id FROM refs m JOIN below ON m.from_id = below.id WHERE m.kind = 'member'
        )
        SELECT 1 FROM below JOIN items d ON d.id = below.id WHERE d.id <> items.id AND d.state IN (${OPEN_SQL})))`;

/** The local day or minute a snooze ends (fields.waitingFor.until, w_5ijkz4x5). */
const SNOOZE_UNTIL_SQL = "json_extract(items.fields, '$.waitingFor.until')";

/** Who should do the item (fields.assignee, w_vzmvwho2). */
const ASSIGNEE_SQL = "json_extract(items.fields, '$.assignee')";

/** The WHERE parts of a filter: everything but the page (`after`, `limit`) and the order. */
export function filterClauses(filter: ListFilter): { clauses: string[]; params: (string | number)[] } {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    const inList = (column: string, values: string[] | undefined) => {
        if (values === undefined || values.length === 0) {
            return;
        }

        clauses.push(`${column} IN (${values.map(() => "?").join(", ")})`);
        params.push(...values);
    };

    if (filter.project !== undefined) {
        clauses.push("project = ?");
        params.push(filter.project);
    }

    inList("project", filter.projects);

    inList("state", filter.states);
    inList("type", filter.types);
    inList("severity", filter.severities);
    inList("id", filter.ids);

    const lower = (tags: readonly string[]) => tags.map((tag) => tag.trim().toLowerCase()).filter((tag) => tag !== "");
    const tagIn = (values: readonly string[]) =>
        `EXISTS (SELECT 1 FROM json_each(items.tags) WHERE lower(json_each.value) IN (${values.map(() => "?").join(", ")}))`;
    const tags = lower([...(filter.tag !== undefined ? [filter.tag] : []), ...(filter.tags ?? [])]);

    if (tags.length > 0 && filter.tagMode === "all") {
        for (const tag of tags) {
            clauses.push(tagIn([tag]));
            params.push(tag);
        }
    } else if (tags.length > 0) {
        clauses.push(tagIn(tags));
        params.push(...tags);
    }

    const notTags = lower(filter.notTags ?? []);

    if (notTags.length > 0) {
        clauses.push(`NOT ${tagIn(notTags)}`);
        params.push(...notTags);
    }

    if (filter.workers !== undefined && filter.workers.length > 0) {
        const any: string[] = [];

        for (const worker of filter.workers) {
            if (worker.none === true) {
                any.push("worker IS NULL");
            } else if (worker.kind !== undefined) {
                any.push("json_extract(worker, '$.kind') = ?");
                params.push(worker.kind);
            } else if (worker.session !== undefined) {
                any.push("json_extract(worker, '$.sessionId') = ?");
                params.push(worker.session);
            }
        }

        if (any.length > 0) {
            clauses.push(`(${any.join(" OR ")})`);
        }
    }

    if (filter.blocked !== undefined) {
        // An open item or something outside the store (w_v164gb6b) blocks it.
        const blocked = `(${BLOCKED_SQL} OR ${OUTSIDE_BLOCKED_SQL})`;
        clauses.push(filter.blocked ? blocked : `NOT ${blocked}`);
    }

    if (filter.ready !== undefined) {
        clauses.push(filter.ready ? READY_SQL : `NOT ${READY_SQL}`);
    }

    if (filter.createdAfter !== undefined) {
        clauses.push("created_ts >= ?");
        params.push(filter.createdAfter);
    }

    if (filter.createdBefore !== undefined) {
        clauses.push("created_ts < ?");
        params.push(filter.createdBefore);
    }

    if (filter.creators !== undefined && filter.creators.length > 0) {
        const any: string[] = [];

        for (const creator of filter.creators) {
            if (creator.kind !== undefined) {
                any.push("json_extract(created_by, '$.kind') = ?");
                params.push(creator.kind);
            } else if (creator.session !== undefined) {
                any.push("json_extract(created_by, '$.sessionId') = ?");
                params.push(creator.session);
            }
        }

        if (any.length > 0) {
            clauses.push(`(${any.join(" OR ")})`);
        }
    }

    if (filter.waiting !== undefined && filter.waiting.length > 0) {
        const any: string[] = [];

        for (const wait of filter.waiting) {
            if (wait.any === true) {
                any.push(WAITING_SQL);
            } else if (wait.none === true) {
                any.push(`NOT ${WAITING_SQL}`);
            } else if (wait.who !== undefined) {
                any.push("lower(json_extract(items.fields, '$.waitingFor.who')) = ?");
                params.push(wait.who.trim().toLowerCase());
            }
        }

        if (any.length > 0) {
            clauses.push(`(${any.join(" OR ")})`);
        }
    }

    if (filter.waitingWhat !== undefined && filter.waitingWhat.length > 0) {
        clauses.push(
            `json_extract(items.fields, '$.waitingFor.what') IN (${filter.waitingWhat.map(() => "?").join(", ")})`
        );
        params.push(...filter.waitingWhat);
    }

    if (filter.assignees !== undefined && filter.assignees.length > 0) {
        const any: string[] = [];

        for (const match of filter.assignees) {
            if (match.any === true) {
                any.push(`${ASSIGNEE_SQL} IS NOT NULL`);
            } else if (match.none === true) {
                any.push(`${ASSIGNEE_SQL} IS NULL`);
            } else if (match.who !== undefined) {
                any.push(`lower(${ASSIGNEE_SQL}) = ?`);
                params.push(match.who.trim().toLowerCase());
            }
        }

        if (any.length > 0) {
            clauses.push(`(${any.join(" OR ")})`);
        }
    }

    if (filter.snoozed === "hide" || filter.snoozed === "only") {
        clauses.push(
            filter.snoozed === "only"
                ? `${SNOOZE_UNTIL_SQL} > ?`
                : `(${SNOOZE_UNTIL_SQL} IS NULL OR ${SNOOZE_UNTIL_SQL} <= ?)`
        );
        params.push(filter.localNow ?? localMinute(new Date()));
    }

    // Old waits (w_uaw57n2p).
    if (filter.waitingSinceBefore !== undefined) {
        clauses.push("json_extract(items.fields, '$.waitingFor.since') <= ?");
        params.push(filter.waitingSinceBefore);
    }

    if (filter.workerSession !== undefined) {
        clauses.push("json_extract(worker, '$.sessionId') = ?");
        params.push(filter.workerSession);
    }

    if (filter.workerKind !== undefined) {
        clauses.push("json_extract(worker, '$.kind') = ?");
        params.push(filter.workerKind);
    }

    if (filter.pairingStates !== undefined && filter.pairingStates.length > 0) {
        const marks = filter.pairingStates.map(() => "?").join(", ");
        clauses.push(`EXISTS (SELECT 1 FROM pairings p WHERE p.item = items.id AND p.state IN (${marks}))`);
        params.push(...filter.pairingStates);
    }

    const text = filter.q?.trim() ?? "";

    if (text.length > 0) {
        const words = text
            .split(/\s+/)
            .filter((word) => /[\p{L}\p{N}]/u.test(word))
            .map((word) => `"${word.replaceAll('"', '""')}"*`);

        if (words.length > 0) {
            clauses.push("(id IN (SELECT id FROM items_fts WHERE items_fts MATCH ?) OR instr(id, ?) > 0)");
            params.push(words.join(" "), text);
        } else {
            clauses.push("instr(id, ?) > 0");
            params.push(text);
        }
    }

    return { clauses, params };
}

/** The ORDER BY of each list order. The `after` cursor pages only by creation. */
const ORDER_BY = {
    created: "created_ts, id",
    manual: SIBLING_ORDER,
    updated: "updated_ts DESC, id DESC",
    due: "json_extract(fields, '$.due') IS NULL, json_extract(fields, '$.due'), created_ts, id",
} as const;

/** One indexed query; rows carry no relations. */
export function selectItems(db: Database, filter: ListFilter): Item[] {
    const { clauses, params } = filterClauses(filter);

    if (filter.after !== undefined) {
        clauses.push("(created_ts, id) > (SELECT created_ts, id FROM items WHERE id = ?)");
        params.push(filter.after);
    }

    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const requested = filter.limit ?? 500;
    const limit = Number.isFinite(requested) ? Math.max(0, Math.min(5000, Math.trunc(requested))) : 500;
    params.push(limit);
    const order = filter.after === undefined ? ORDER_BY[filter.order ?? "created"] : ORDER_BY.created;
    return db
        .query<ItemRow, (string | number)[]>(`SELECT * FROM items${where} ORDER BY ${order} LIMIT ?`)
        .all(...params)
        .map(rowToItem);
}
