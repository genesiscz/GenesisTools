import type { Database } from "bun:sqlite";
import { SafeJSON } from "@genesiscz/utils/json";
import { mentionName } from "../mentions";
import type { Change } from "../model/change";
import { type IdentitySource, identityOf } from "../model/identity";
import type { Claim, Item, ItemId, Pointer, Reference } from "../model/item";
import { type ItemState, OPEN_STATES } from "../model/vocab";
import { localMinute } from "../snooze";
import {
    type ItemRow,
    rowToItem,
    selectAccepted,
    selectChanges,
    selectClaims,
    selectItem,
    selectItemOfOrigin,
    selectLastRank,
    selectMemberBySlot,
    selectPairings,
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
    /** places "owner": only a place that an owner gave the item, and each thing above it, makes a lead. */
    roleEvidence(
        id: string,
        self: string | null,
        lineage: readonly string[],
        places?: "all" | "owner"
    ): { worker: boolean; lead: boolean };
    changes(id: string): Change[];
    pointers(id: string): Pointer[];
    /** The highest rank of the store. */
    lastRank(): string | null;
    /** The nearest rank below or above one, over every item. */
    rankNear(rank: string, side: "below" | "above"): string | null;
    /** The ranked items from a rank on, that rank included, nearest first. */
    ranksFrom(rank: string, side: "below" | "above", limit: number): { id: ItemId; rank: string }[];
    /** The one item that an integration filed for this origin key, in any state. */
    itemOfOrigin(key: string): ItemId | null;
    itemOfPairing(connector: string, remoteKey: string): ItemId | null;
    /** Somebody accepted the item, and nobody took that back. */
    accepted(id: string): boolean;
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

/**
 * The key a claim row is stored under (claims.session_id), as identityOf(...).session computes it: the session id, and
 * "<personId>/<sessionId>" for an actor of a person, so two people with one session id never share a claim or a role.
 * An actor with no session keys by its harness, as before people.
 */
export function claimKeyOf(actor: IdentitySource): string {
    const session = identityOf(actor).session;

    if (session !== null) {
        return session;
    }

    return actor.person === undefined ? `${actor.harness}:unknown` : `${actor.person.id}/${actor.harness}:unknown`;
}

/** The role evidence key of a claim: the stored key itself (claimKeyOf). */
const CLAIM_KEY = "c.session_id";
/** The role evidence key of an item's creator, as identityOf(...).session computes it from the journal actor. */
const sessionKeySql = (actor: string) =>
    `CASE WHEN json_extract(${actor}, '$.person.id') IS NULL THEN json_extract(${actor}, '$.sessionId') ELSE json_extract(${actor}, '$.person.id') || '/' || json_extract(${actor}, '$.sessionId') END`;
const CREATOR_KEY = sessionKeySql("i.created_by");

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
        roleEvidence(id, self, lineage, places = "all") {
            const evidence = db
                .query<{ worker: number; lead: number }, [string, string, string, string | null, string]>(`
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
                        AND (? = 'all' OR json_extract(r.by, '$.kind') = 'owner')
                )
                SELECT EXISTS (
                    SELECT 1 FROM claims c
                    WHERE ${CLAIM_KEY} = ? AND c.active = 1
                      AND (c.item = start.id OR c.item IN (SELECT from_id FROM refs WHERE kind = 'member' AND to_id = start.id))
                ) AS worker,
                EXISTS (
                    SELECT 1 FROM ancestors a JOIN items i ON i.id = a.id
                    WHERE a.id <> ? AND (
                        ${CREATOR_KEY} IN (SELECT value FROM leads)
                        OR EXISTS (
                            SELECT 1 FROM claims c WHERE c.item = a.id AND c.active = 1
                               AND ${CLAIM_KEY} IN (SELECT value FROM leads)
                        )
                    )
                ) AS lead
                FROM start
            `)
                .get(SafeJSON.stringify(lineage), id, places, self, id);
            return { worker: evidence?.worker === 1, lead: evidence?.lead === 1 };
        },
        changes: (id) => selectChanges(db, id),
        pointers: (id) => selectPointers(db, id),
        lastRank: () => selectLastRank(db),
        rankNear: (rank, side) => selectRankNear(db, rank, side),
        ranksFrom: (rank, side, limit) => selectRanksFrom(db, { rank, side, limit }),
        itemOfOrigin: (key) => selectItemOfOrigin(db, key),
        accepted: (id) => selectAccepted(db, id),
        itemOfPairing: (connector, remoteKey) => selectPairings(db, { connector, remoteKey })[0]?.item ?? null,
    };

    return view;
}

/** One way an item's last worker matches: a session, an owner at any surface, or nobody. */
export interface WorkerMatch {
    session?: string;
    kind?: "owner";
    /** With session or kind: only the writes of this person. */
    person?: string;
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

/**
 * The items of `projects` that block an open item of another project: those a store can hold an old copy of. With
 * `blockedIn`, only those that block an item of one of these projects.
 */
export function blockersFrom(
    db: Database,
    { projects, blockedIn }: { projects: readonly string[]; blockedIn?: readonly string[] }
): { id: string; project: string }[] {
    const list = SafeJSON.stringify(projects, { strict: true });
    const within = blockedIn === undefined ? [] : [SafeJSON.stringify(blockedIn, { strict: true })];
    return db
        .query<{ id: string; project: string }, string[]>(
            `SELECT DISTINCT s.id, s.project FROM refs b
             JOIN items s ON s.id = b.from_id JOIN items t ON t.id = b.to_id
             WHERE b.kind = 'blocks' AND t.state IN (${OPEN_SQL})
               AND s.project IN (SELECT value FROM json_each(?))
               AND t.project NOT IN (SELECT value FROM json_each(?))
               ${within.length === 0 ? "" : "AND t.project IN (SELECT value FROM json_each(?))"}`
        )
        .all(list, list, ...within);
}

/**
 * Makes this connection read these items in these states, as another store holds them; nothing is written. A temporary
 * view stands in front of the table, so every read of the connection agrees.
 */
export function assumeStates(db: Database, states: ReadonlyMap<string, ItemState>): void {
    // A view takes no parameters, so only a plain id goes into its text.
    const known = [...states].filter(([id]) => /^\w+$/.test(id));

    if (known.length === 0) {
        return;
    }

    const cases = known.map(([id, state]) => `WHEN '${id}' THEN '${state}'`).join(" ");
    const columns = db
        .query<{ name: string }, []>("SELECT name FROM pragma_table_info('items')")
        .all()
        .map(({ name }) => (name === "state" ? `CASE id ${cases} ELSE state END AS state` : `"${name}"`));
    db.run(`CREATE TEMP VIEW items AS SELECT ${columns.join(", ")} FROM main.items`);
}

/** One way an item's creator matches: a session, or any actor of a kind (an owner, an agent). */
export interface CreatorMatch {
    session?: string;
    kind?: "owner" | "agent";
    /** With session or kind: only the writes of this person. */
    person?: string;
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
     * About any of these people (w_o3zg6wel), each a name as a mention holds it, without case: given to them (the
     * assignee), for them, waiting for them, or named by `@name` in the title, the text, the acceptance or the current
     * text of a comment. What a person mention of the dashboard opens.
     */
    about?: string[];
    /**
     * Snooze (w_5ijkz4x5): "hide" leaves out an item whose wait has an `until` still ahead, "only" keeps only those,
     * "show" (or absent) does not look. The list and outline handlers pass "hide" unless asked.
     */
    snoozed?: "hide" | "show" | "only";
    /** The local minute (YYYY-MM-DDTHH:mm) a snooze compares with; the real clock when absent. */
    localNow?: string;
    /** Old waits (w_uaw57n2p): the wait started at or before this time (ISO). */
    waitingSinceBefore?: string;
    /** Closed at or after this time (ISO). */
    closedSince?: string;
    ids?: string[];
    workerSession?: string;
    /** "owner": the last worker was an owner, at any surface. It is what "me" means for an owner, who has no session. */
    workerKind?: "owner";
    /** Only items with a connector pairing in one of these states. */
    pairingStates?: string[];
    /** "none": only items without a due day; "any": only items with one. */
    due?: "none" | "any";
    /** "none": only items without a start day; "any": only items with one. */
    start?: "none" | "any";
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
/** Open or reopened, waits for nobody, unclaimed, not blocked (by an item or from outside), and no open child or member at any depth below. */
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

/** A person field equals a mention name: lower case, a space read as the dash a mention writes for it. */
const personIs = (column: string) => `replace(lower(${column}), ' ', '-') = ?`;

/** The item's own words as a mention reads them: title, text and acceptance, lower case, a space at each end. */
const MENTION_TEXT_SQL =
    "(' ' || lower(items.title || char(10) || coalesce(items.body, '') || char(10) || coalesce(items.acceptance, '')) || ' ')";

/** What may stand before a mention (the PERSON rule of mentions.ts): a space, a line break or an opening bracket. */
const MENTION_LEAD = " \t\n\r(";

/**
 * A comment names the person in its current text: the comment or its last edit holds the name in `mentions` (kept
 * lower case when it was written), and no later edit or delete of that comment followed.
 */
/** A comment change `c` (a comment or an edit of one) still holds its words: no later edit or delete of that comment. */
export const COMMENT_CURRENT_SQL = `NOT EXISTS (SELECT 1 FROM changes later WHERE later.item = c.item AND later.seq > c.seq
        AND later.kind IN ('comment-edited', 'comment-deleted')
        AND json_extract(later.payload, '$.comment') =
            CASE WHEN c.kind = 'commented' THEN c.seq ELSE json_extract(c.payload, '$.comment') END)`;

const COMMENT_NAMES_SQL = `EXISTS (SELECT 1 FROM changes c, json_each(c.payload, '$.mentions') m
    WHERE c.item = items.id AND c.kind IN ('commented', 'comment-edited') AND m.value = ?
    AND ${COMMENT_CURRENT_SQL})`;

/**
 * About a person (w_o3zg6wel): the assignee, the "for", the wait's who, a comment, or a mention in its own words. The
 * text match is ASCII lower case and also counts a mention inside code, which the comment's kept names leave out.
 */
const ABOUT_SQL = `(${personIs(ASSIGNEE_SQL)} OR ${personIs("items.for_who")}
    OR ${personIs("json_extract(items.fields, '$.waitingFor.who')")} OR ${COMMENT_NAMES_SQL}
    OR ${MENTION_TEXT_SQL} GLOB ? OR ${MENTION_TEXT_SQL} GLOB ?)`;

/** The params of ABOUT_SQL for one name: a name ends at a sign a name cannot hold, or at a full stop or dash before one. */
function aboutParams(name: string): string[] {
    return [
        name,
        name,
        name,
        name,
        `*[${MENTION_LEAD}]@${name}[^a-z0-9_.-]*`,
        `*[${MENTION_LEAD}]@${name}[.-][^a-z0-9_]*`,
    ];
}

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
                continue;
            }

            const all: string[] = [];

            if (worker.kind !== undefined) {
                all.push("json_extract(worker, '$.kind') = ?");
                params.push(worker.kind);
            } else if (worker.session !== undefined) {
                all.push("json_extract(worker, '$.sessionId') = ?");
                params.push(worker.session);
            }

            if (all.length > 0 && worker.person !== undefined) {
                all.push("json_extract(worker, '$.person.id') = ?");
                params.push(worker.person);
            }

            if (all.length > 0) {
                any.push(all.join(" AND "));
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
            const all: string[] = [];

            if (creator.kind !== undefined) {
                all.push("json_extract(created_by, '$.kind') = ?");
                params.push(creator.kind);
            } else if (creator.session !== undefined) {
                all.push("json_extract(created_by, '$.sessionId') = ?");
                params.push(creator.session);
            }

            if (all.length > 0 && creator.person !== undefined) {
                all.push("json_extract(created_by, '$.person.id') = ?");
                params.push(creator.person);
            }

            if (all.length > 0) {
                any.push(all.join(" AND "));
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

    if (filter.about !== undefined && filter.about.length > 0) {
        const names = [...new Set(filter.about.map((raw) => mentionName(raw.replace(/^@/, "")).toLowerCase()))].filter(
            (name) => name.length > 0
        );

        if (names.length > 0) {
            clauses.push(`(${names.map(() => ABOUT_SQL).join(" OR ")})`);
            params.push(...names.flatMap(aboutParams));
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

    if (filter.closedSince !== undefined) {
        clauses.push("closed_ts >= ?");
        params.push(filter.closedSince);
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

    // A planned day is there or it is not (the calendar's list of items without one).
    for (const day of ["due", "start"] as const) {
        const wanted = filter[day];

        if (wanted !== undefined) {
            clauses.push(`json_extract(items.fields, '$.${day}') IS ${wanted === "none" ? "" : "NOT "}NULL`);
        }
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

/** The ORDER BY of each list order. */
const ORDER_BY = {
    created: "created_ts, id",
    manual: SIBLING_ORDER,
    updated: "updated_ts DESC, id DESC",
    due: "json_extract(fields, '$.due') IS NULL, json_extract(fields, '$.due'), created_ts, id",
} as const;

/** The sort key of each order the `after` cursor pages in: the same terms as its ORDER BY, none of them null. */
const CURSOR_KEY = {
    created: "created_ts, id",
    manual: "rank IS NULL, COALESCE(rank, ''), created_ts, id",
    due: "json_extract(fields, '$.due') IS NULL, COALESCE(json_extract(fields, '$.due'), ''), created_ts, id",
} as const;

/** How many items match the filter: the clauses of `selectItems`, with no cursor, order or cap. */
export function countItems(db: Database, filter: ListFilter): number {
    const { clauses, params } = filterClauses(filter);
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    return (
        db.query<{ n: number }, (string | number)[]>(`SELECT COUNT(*) AS n FROM items${where}`).get(...params)?.n ?? 0
    );
}

/** One indexed query; rows carry no relations. */
export function selectItems(db: Database, filter: ListFilter): Item[] {
    const { clauses, params } = filterClauses(filter);

    // The cursor follows the order of the first page, else a later page skips and repeats items. `updated` has no
    // cursor: the handler refuses it, and here it pages by creation.
    const order = filter.order ?? "created";
    const paged = order === "updated" ? "created" : order;

    if (filter.after !== undefined) {
        clauses.push(`(${CURSOR_KEY[paged]}) > (SELECT ${CURSOR_KEY[paged]} FROM items WHERE id = ?)`);
        params.push(filter.after);
    }

    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const requested = filter.limit ?? 500;
    const limit = Number.isFinite(requested) ? Math.max(0, Math.min(5000, Math.trunc(requested))) : 500;
    params.push(limit);
    const orderBy = ORDER_BY[filter.after === undefined ? order : paged];
    return db
        .query<ItemRow, (string | number)[]>(`SELECT * FROM items${where} ORDER BY ${orderBy} LIMIT ?`)
        .all(...params)
        .map(rowToItem);
}

/** The most rows one query of `selectItems` gives. */
const PAGE = 5000;

/**
 * Every item that matches, page by page: for a list that is cut by its own conditions only, so no cap of one query may
 * drop an item. The pages follow the creation order, which is the one order the cursor has besides "manual" and "due".
 */
export function selectAllItems(db: Database, filter: Omit<ListFilter, "limit" | "after" | "order">): Item[] {
    const items: Item[] = [];

    for (;;) {
        const page = selectItems(db, { ...filter, limit: PAGE, after: items.at(-1)?.id });
        items.push(...page);

        if (page.length < PAGE) {
            return items;
        }
    }
}
