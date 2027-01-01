/** The reads of the work store. Each one is a pure read: it never writes a row, a cursor or a journal entry. */
import type { Database } from "bun:sqlite";
import { SafeJSON } from "@genesiscz/utils/json";
import type { NextAction } from "@genesiscz/utils/output/reply";
import { type ChecklistCount, checklistCount } from "./checklist";
import type { Change } from "./model/change";
import { identityOf } from "./model/identity";
import type { Item, ItemId, Pointer, Reference, WorkerStamp } from "./model/item";
import { asItemId, stampOf } from "./model/item";
import { type RowOrigin, rowOriginOf } from "./model/origin";
import { isUntouchedFind, UNTOUCHED_DAYS } from "./model/untouched";
import type { ItemState, ItemType, Severity, TriageGroup } from "./model/vocab";
import { isOpenState } from "./model/vocab";
import { type ItemRepository, repositoryOf } from "./repository";
import { type ItemRow, slotOrder, toRow, workerLabel } from "./row";
import {
    foundUnaccepted,
    rowToItem,
    type ItemRow as StoredItemRow,
    selectItem,
    selectLatestFinish,
} from "./store/rows";
import {
    countItems,
    type ListFilter,
    SIBLING_ORDER,
    type StoreView,
    selectAllItems,
    selectItems,
    sqlView,
} from "./store/view";
import { ancestorsOf, descendantIds, type Rollup, rollupOf, rootIds } from "./tree";
import { isEventProof } from "./triggers/types";
import { isWatching } from "./watch";
import type { PairingRow } from "./wire";

export { type ItemRow, toRow, workerLabel } from "./row";

export interface ListQuery extends ListFilter {
    /** Members of a handoff, or children of an item in the plan tree. */
    under?: string;
    /** Items spotted during this handoff or during one of its members. */
    spottedIn?: string;
    /** With `under`: every level below it, not only the first. */
    deep?: boolean;
    /** Only the tops of the tree: an item with no parent that no handoff holds. */
    top?: boolean;
}

function idsUnder(db: Database, ref: string, deep: boolean): { ids: string[]; slots: Map<string, string> } | null {
    const view = sqlView(db);
    const resolved = view.resolve(ref);

    if (resolved === null) {
        return null;
    }

    const slots = new Map<string, string>();
    const ids: string[] = [];

    for (const r of view.refsFrom(resolved.item.id)) {
        if (r.kind === "member") {
            ids.push(r.to);
            slots.set(r.to, r.slot ?? "");
        }
    }

    for (const r of view.refsTo(resolved.item.id)) {
        if (r.kind === "parent") {
            ids.push(r.from);
        }
    }

    return { ids: deep ? descendantIds(db, resolved.item.id) : ids, slots };
}

function idsSpottedIn(db: Database, ref: string): string[] | null {
    const view = sqlView(db);
    const resolved = view.resolve(ref);

    if (resolved === null) {
        return null;
    }

    const targets = new Set<string>([resolved.item.id]);

    for (const r of view.refsFrom(resolved.item.id)) {
        if (r.kind === "member") {
            targets.add(r.to);
        }
    }

    const placeholders = [...targets].map(() => "?").join(", ");
    return (
        db
            .query(`SELECT from_id FROM refs WHERE kind = 'spotted-in' AND to_id IN (${placeholders}) ORDER BY id`)
            .all(...targets) as { from_id: string }[]
    ).map((row) => row.from_id);
}

/** The most rows one query reads (`selectItems`): a list that is sorted or filtered after the read takes them all first. */
export const READ_CAP = 5000;

export type ListResult = { ok: true; rows: ItemRow[] } | { ok: false; missing: string };

/** The store filter of a list query, with the slots of the handoff it reads under; empty when no item can match. */
type ListScope =
    | { ok: true; filter: ListFilter; slots: Map<string, string>; empty: boolean }
    | { ok: false; missing: string };

function listScope(db: Database, query: ListQuery): ListScope {
    const filter: ListFilter = { ...query };
    let slots = new Map<string, string>();

    if (query.after !== undefined && selectItem(db, query.after) === null) {
        return { ok: false, missing: query.after };
    }
    if (query.under !== undefined) {
        const under = idsUnder(db, query.under, query.deep === true);

        if (under === null) {
            return { ok: false, missing: query.under };
        }

        filter.ids = intersect(filter.ids, under.ids);
        slots = under.slots;
        filter.order = query.order === "updated" ? "updated" : "manual";
    }

    if (query.top === true) {
        filter.ids = intersect(filter.ids, rootIds(db, query.project));
        filter.order = query.order === "updated" ? "updated" : "manual";
    }

    if (query.spottedIn !== undefined) {
        const spotted = idsSpottedIn(db, query.spottedIn);

        if (spotted === null) {
            return { ok: false, missing: query.spottedIn };
        }

        filter.ids = intersect(filter.ids, spotted);
    }

    return { ok: true, filter, slots, empty: filter.ids !== undefined && filter.ids.length === 0 };
}

export function listItems(db: Database, query: ListQuery): ListResult {
    const scope = listScope(db, query);

    if (!scope.ok) {
        return scope;
    }

    if (scope.empty) {
        return { ok: true, rows: [] };
    }

    const { filter, slots } = scope;

    if (slots.size === 0 || filter.order === "updated") {
        return { ok: true, rows: selectItems(db, filter).map((item) => toRow(item, slots.get(item.id))) };
    }

    // The slot order is the order of this list, so the cursor and the limit apply to it, not to the rank order.
    const all = selectItems(db, { ...filter, after: undefined, limit: READ_CAP })
        .map((item) => toRow(item, slots.get(item.id)))
        .sort((a, b) => slotOrder(a.slot) - slotOrder(b.slot));
    const at = query.after === undefined ? -1 : all.findIndex((row) => row.ref === query.after);
    const from = query.after !== undefined && at === -1 ? all.length : at + 1;
    const limit = query.limit !== undefined && Number.isFinite(query.limit) ? query.limit : 500;

    return { ok: true, rows: all.slice(from, from + Math.max(0, Math.trunc(limit))) };
}

/** How many items `listItems` gives for the query, with no page, cursor or order (w_5spr2xrb). */
export function countListItems(
    db: Database,
    query: ListQuery
): { ok: true; count: number } | { ok: false; missing: string } {
    const scope = listScope(db, { ...query, after: undefined });

    if (!scope.ok) {
        return scope;
    }

    return { ok: true, count: scope.empty ? 0 : countItems(db, scope.filter) };
}

/** The same 500-item page per container as list --under, read for all containers together. */
export function membersByContainer(db: Database, containers: readonly string[]): Map<string, ItemRow[]> {
    const rows = db
        .query<StoredItemRow & { container: string; slot: string | null }, [string]>(`
        WITH selected AS (SELECT value AS id FROM json_each(?)),
        edges AS (
            SELECT r.from_id AS container, r.to_id AS child, COALESCE(r.slot, '') AS slot
            FROM refs r JOIN selected s ON s.id = r.from_id
            WHERE r.kind = 'member'
              AND r.id = (SELECT MAX(m.id) FROM refs m WHERE m.kind = 'member' AND m.from_id = r.from_id AND m.to_id = r.to_id)
            UNION ALL
            SELECT r.to_id, r.from_id, NULL FROM refs r JOIN selected s ON s.id = r.to_id WHERE r.kind = 'parent'
        ),
        ranked AS (
            SELECT i.*, e.container, MAX(e.slot) AS slot,
                   ROW_NUMBER() OVER (PARTITION BY e.container ORDER BY i.created_ts, i.id) AS position
            FROM edges e JOIN items i ON i.id = e.child
            GROUP BY e.container, i.id
        )
        SELECT * FROM ranked WHERE position <= 500 ORDER BY container, position
    `)
        .all(SafeJSON.stringify(containers));
    const groups = new Map<string, ItemRow[]>();
    for (const row of rows) {
        const members = groups.get(row.container) ?? [];
        members.push(toRow(rowToItem(row), row.slot ?? undefined));
        groups.set(row.container, members);
    }
    for (const members of groups.values()) {
        members.sort((a, b) => slotOrder(a.slot) - slotOrder(b.slot));
    }
    return groups;
}

function intersect(current: string[] | undefined, next: string[]): string[] {
    const ids = new Set(next);
    return current === undefined ? next : current.filter((id) => ids.has(id));
}

export interface ShowResult {
    item: Item;
    /** An integration filed it and nobody accepted it: somebody outside wrote the title. */
    titleOutside?: true;
    /** When an outside event ended it and nobody said so since; a surface offers to undo that. */
    eventEnded?: string;
    /** With eventEnded: a reopen sends its reason to the session that worked on it. */
    reopenTells?: boolean;
    refs: { out: Reference[]; in: Reference[] };
    pointers: Pointer[];
    log: Change[];
    members?: ItemRow[];
    /** The path above it, the top first. */
    ancestors: ItemRow[];
    /** Its children in the plan tree, in the manual order. */
    children: ItemRow[];
    /** The counts of everything below it; absent when nothing is. */
    rollup?: Rollup;
    /** Its outside copies, one per connector; absent when it has none. Only the `show` method reads them. */
    pairings?: PairingRow[];
    /** Whether the reader watches it. */
    watching: boolean;
    /** The git repository its work happened in, with the forge's commit pages; absent when no change names one. */
    repository?: ItemRepository;
    /**
     * The targets of the bare references its proofs and comments name, by `linkify.ts` key; only the ones that resolve.
     * A merge request and a commit give their page on the forge; a file gives its whole path with "#L<line>".
     */
    links?: Record<string, string>;
}

/** A comment's payload as `show` gives it: its id, its newest text, and when it was edited or that it was deleted. */
export interface ShownComment {
    id: string;
    text?: string;
    edited?: string;
    deleted?: boolean;
    /** The people its newest text names. */
    mentions?: string[];
}

/**
 * The log as a reader sees it: each comment carries its id and its newest text, a deleted one loses its text, and the
 * edit and delete changes fold into the comment they changed. The journal keeps every one of them.
 */
export function foldComments(log: Change[]): Change[] {
    const comments = new Map<number, ShownComment>();

    for (const change of log) {
        const payload = change.payload !== null && typeof change.payload === "object" ? change.payload : {};
        const text = Reflect.get(payload, "text");
        const mentions = Reflect.get(payload, "mentions");
        const named = Array.isArray(mentions) ? { mentions: mentions.map(String) } : {};

        if (change.kind === "commented") {
            comments.set(change.seq, {
                id: String(change.seq),
                ...(typeof text === "string" ? { text } : {}),
                ...named,
            });
            continue;
        }

        const target = comments.get(Number(Reflect.get(payload, "comment")));

        if (target === undefined) {
            continue;
        }

        if (change.kind === "comment-edited" && typeof text === "string") {
            target.text = text;
            target.edited = change.ts;
            delete target.mentions;
            Object.assign(target, named);
        }

        if (change.kind === "comment-deleted") {
            delete target.text;
            delete target.mentions;
            target.deleted = true;
        }
    }

    return log.flatMap((change) => {
        if (change.kind === "comment-edited" || change.kind === "comment-deleted") {
            return [];
        }

        const comment = change.kind === "commented" ? comments.get(change.seq) : undefined;
        return [comment === undefined ? change : { ...change, payload: comment }];
    });
}

/**
 * The proofs as a reader sees them: a finish carries the newest text of its proof and when it was edited
 * (`proof.edited`). Each edit also stays in the log as its own row (`proof-edited`, with the text before and after,
 * its writer and its time), so the item's history says who corrected the proof and what it said before. The journal
 * keeps every version.
 */
export function foldProofs(log: Change[]): Change[] {
    const edits = new Map<number, { text: string; ts: string }>();

    for (const change of log) {
        const payload = change.payload !== null && typeof change.payload === "object" ? change.payload : {};
        const finish = Reflect.get(payload, "finish");
        const text = Reflect.get(payload, "text");

        if (change.kind === "proof-edited" && typeof finish === "number" && typeof text === "string") {
            edits.set(finish, { text, ts: change.ts });
        }
    }

    return log.flatMap((change) => {
        const edit = change.kind === "moved" ? edits.get(change.seq) : undefined;
        const payload = change.payload !== null && typeof change.payload === "object" ? change.payload : {};
        const proof = Reflect.get(payload, "proof");

        if (edit === undefined || proof === null || typeof proof !== "object") {
            return [change];
        }

        return [{ ...change, payload: { ...payload, proof: { ...proof, text: edit.text, edited: edit.ts } } }];
    });
}

/** One item with its context; `watcher` (see `watcherOf`) sets `watching`. */
export function showItem(db: Database, ref: string, watcher?: string): ShowResult | null {
    const view = sqlView(db);
    const resolved = view.resolve(ref);

    if (resolved === null) {
        return null;
    }

    const item = resolved.item;
    const out = view.refsFrom(item.id);
    const children = db
        .query<StoredItemRow, [string]>(
            `SELECT * FROM items WHERE id IN (SELECT from_id FROM refs WHERE kind = 'parent' AND to_id = ?)
             ORDER BY ${SIBLING_ORDER}`
        )
        .all(item.id)
        .map((row) => toRow(rowToItem(row)));
    const result: ShowResult = {
        item,
        refs: { out, in: view.refsTo(item.id) },
        pointers: view.pointers(item.id),
        log: foldProofs(foldComments(view.changes(item.id))),
        ancestors: ancestorsOf(db, item.id),
        children,
        watching: watcher !== undefined && isWatching(db, item.id, watcher),
    };

    if (foundUnaccepted(db, item.id, item.fields.origin !== undefined)) {
        result.titleOutside = true;
    }

    const ended = item.state === "done" ? endedByEventAt(result.log) : null;

    if (ended !== null) {
        result.eventEnded = ended;
        result.reopenTells = reopenTells(db, item.id);
    }

    const rollup = rollupOf(db, [item.id]).get(item.id);

    if (rollup !== undefined && rollup.total > 0) {
        result.rollup = rollup;
    }

    const repository = repositoryOf(db, item);

    if (repository !== undefined) {
        result.repository = repository;
    }

    if (item.type === "handoff" || item.type === "epic") {
        const listed = listItems(db, { under: item.id });
        result.members = listed.ok ? listed.rows : [];
    }

    return result;
}

/** The newest finish of the log: its time when an outside event made it, null when a person or an agent did. */
export function endedByEventAt(log: readonly Change[]): string | null {
    for (let index = log.length - 1; index >= 0; index -= 1) {
        const change = log[index];

        if (change === undefined || change.kind !== "moved") {
            continue;
        }

        const payload = change.payload !== null && typeof change.payload === "object" ? change.payload : {};
        const to = Reflect.get(payload, "to");
        const proof = Reflect.get(payload, "proof");
        const text = proof !== null && typeof proof === "object" ? Reflect.get(proof, "text") : undefined;

        if ((to === "done" || to === "fixed") && typeof text === "string") {
            return isEventProof(change.actor.kind, text) ? change.ts : null;
        }
    }

    return null;
}

/** The same for one item, from its journal alone. */
export function itemEndedByEventAt(db: Database, ref: string): string | null {
    const view = sqlView(db);
    const resolved = view.resolve(ref);
    return resolved === null ? null : endedByEventAt(foldProofs(view.changes(resolved.item.id)));
}

/** Whether a reopen has a session to message. */
export function reopenTells(db: Database, ref: string): boolean {
    const resolved = sqlView(db).resolve(ref);
    return resolved !== null && Boolean(workerOf(db, resolved.item.id)?.sessionId);
}

/** The worker a reopen goes to: the last finisher, else the last claimer of the item or of a handoff that holds it. */
export function workerOf(db: Database, id: ItemId): WorkerStamp | null {
    const view = sqlView(db);
    const item = view.item(id);

    if (item === null) {
        return null;
    }

    // Only the newest finish is read, not the item's journal: triage asks this for up to 2000 candidates.
    const finished = selectLatestFinish(db, id);

    // An event or a tracker that ended the item did no work, and no message reaches it.
    if (finished !== null && finished.actor.kind !== "connector") {
        return stampOf(finished.actor);
    }

    return latestClaim(view, item, false) ?? (item.worker?.kind === "connector" ? null : (item.worker ?? null));
}

/** The session that holds a live claim on it (or on its handoff), or null. */
export function holderOf(db: Database, id: ItemId): WorkerStamp | null {
    const view = sqlView(db);
    const item = view.item(id);
    return item === null ? null : latestClaim(view, item, true);
}

function latestClaim(view: StoreView, item: Item, activeOnly: boolean): WorkerStamp | null {
    const claims = [item.id, ...view.memberships(item.id).map(({ handoff }) => handoff)].flatMap((id) =>
        view.claims({ item: id, ...(activeOnly ? { active: true } : {}) })
    );
    claims.sort((a, b) => Number(b.active) - Number(a.active) || b.ts.localeCompare(a.ts));
    return claims[0]?.by ?? null;
}

export type { TriageGroup } from "./model/vocab";

export interface TriageRow {
    ref: string;
    group: TriageGroup;
    type: ItemType;
    state: ItemState;
    title: string;
    where?: string;
    why?: string;
    userSees?: string;
    severity?: Severity;
    spottedIn?: { ref: string; title: string; state: ItemState };
    spottedBy?: string;
    /** The harness of the session that spotted it, so a page can name a session without a title as "harness · id". */
    spottedHarness?: string;
    /** When it was created (spotted), so a triage row can say its age. */
    createdTs: string;
    worker?: string;
    /** The ticked and all task lines of its acceptance text, so the line says "2/3" before a confirm. */
    checks?: ChecklistCount;
    /** Where an integration found it. */
    origin?: RowOrigin;
    next: NextAction[];
}

/** Answers whether a session is alive: true, false, or null when nobody can tell. */
export type Liveness = (sessionId: string, harness: string) => Promise<boolean | null>;

function triageNext(item: Item, group: TriageGroup): NextAction[] {
    const ref = item.id;

    if (group === "found-untouched") {
        const why = `Nobody touched it for ${UNTOUCHED_DAYS} days.`;
        return [
            { do: "drop it, when the owner agrees", call: { method: "drop", params: { refs: [ref], why } } },
            { do: "accept it", call: { method: "accept", params: { refs: [ref] } } },
        ];
    }

    if (group === "awaits-owner") {
        return [
            { do: "confirm it", call: { method: "confirm", params: { refs: [ref] } } },
            { do: "reject it with the reason", call: { method: "reopen", params: { ref, why: "<text>" } } },
        ];
    }

    if (group === "reopened-no-worker" || group === "active-worker-gone") {
        return [
            { do: "hand it to another agent", call: { method: "handoff", params: { title: item.title, from: [ref] } } },
            { do: "drop it with a reason", call: { method: "drop", params: { refs: [ref], why: "<text>" } } },
            { do: "ask the owner who should take it", ask: `Who should take ${ref} (${item.title})?` },
        ];
    }

    return [
        { do: "accept it", call: { method: "accept", params: { refs: [ref] } } },
        { do: "drop it with a reason", call: { method: "drop", params: { refs: [ref], why: "<text>" } } },
        { do: "add it to a handoff", call: { method: "addMember", params: { refs: [ref], to: "<handoff>" } } },
        { do: "make a handoff from these", call: { method: "handoff", params: { title: "<title>", from: [ref] } } },
    ];
}

/**
 * The dangling check: what nobody owns, and what waits for the owner's confirm, in six groups, each row with its
 * context and its next actions.
 */
export async function triage(
    db: Database,
    project: string | undefined,
    alive: Liveness,
    now = new Date()
): Promise<TriageRow[]> {
    const view = sqlView(db);
    const rows: TriageRow[] = [];
    const probes = new Map<string, Promise<boolean | null>>();
    const probeOnce = (sessionId: string, harness: string): Promise<boolean | null> => {
        const key = `${harness}\u0000${sessionId}`;
        let probe = probes.get(key);

        if (probe === undefined) {
            probe = alive(sessionId, harness);
            probes.set(key, probe);
        }

        return probe;
    };
    const scope = project !== undefined ? { project } : {};
    // What waits for the owner is read by itself, so no backlog of the other states pushes it past a limit.
    // Every one of them: a group says how many it holds in all, so no cap may cut it here.
    const candidates = selectAllItems(db, { ...scope, states: ["spotted", "reopened", "active", "fixed"] });

    for (const item of candidates) {
        if (item.type === "handoff") {
            continue;
        }

        const spottedRef = view.refsFrom(item.id).find((r) => r.kind === "spotted-in");
        const spottedIn = spottedRef !== undefined ? selectItem(db, spottedRef.to) : null;
        let group: TriageGroup | null = null;
        let worker = item.worker ?? null;

        if (item.state === "spotted") {
            const loose = spottedIn !== null && !isOpenState(spottedIn.state) ? "spotted-in-finished" : "spotted";
            group = isUntouchedFind(item, { now }) ? "found-untouched" : loose;
        } else if (item.state === "fixed") {
            group = "awaits-owner";
            worker = workerOf(db, item.id);
        } else {
            const workerFor = (row: Item) =>
                row.state === "active" ? latestClaim(view, row, true) : workerOf(db, row.id);
            worker = workerFor(item);
            // The owner is a person at a surface (the board, the widget), never a session that can die: a claim
            // of the owner is live, so a drag to Active is not "worker gone" a moment later (W1-20).
            const live =
                worker !== undefined && worker !== null && identityOf(worker).ownerKind
                    ? true
                    : worker?.sessionId
                      ? await probeOnce(worker.sessionId, worker.harness)
                      : false;
            const current = view.item(item.id);

            if (current?.rev !== item.rev || current.state !== item.state) {
                continue;
            }

            const currentWorker = workerFor(current);

            if (currentWorker?.sessionId !== worker?.sessionId || currentWorker?.harness !== worker?.harness) {
                continue;
            }

            if (live === false) {
                group = item.state === "reopened" ? "reopened-no-worker" : "active-worker-gone";
            }
        }

        if (group === null) {
            continue;
        }

        const checks = checklistCount(item.acceptance);
        rows.push({
            ref: item.id,
            group,
            type: item.type,
            state: item.state,
            title: item.title,
            ...(item.fields.where !== undefined ? { where: item.fields.where } : {}),
            ...(item.fields.why !== undefined ? { why: item.fields.why } : {}),
            ...(item.fields.userSees !== undefined ? { userSees: item.fields.userSees } : {}),
            ...(item.severity !== undefined ? { severity: item.severity } : {}),
            ...(spottedIn !== null
                ? { spottedIn: { ref: spottedIn.id, title: spottedIn.title, state: spottedIn.state } }
                : {}),
            spottedBy: item.createdBy.sessionTitle ?? item.createdBy.sessionId ?? item.createdBy.harness,
            ...(item.createdBy.harness.length > 0 ? { spottedHarness: item.createdBy.harness } : {}),
            createdTs: item.createdTs,
            ...(worker !== null ? { worker: workerLabel(worker) } : {}),
            ...(checks !== undefined ? { checks } : {}),
            ...(item.fields.origin !== undefined ? { origin: rowOriginOf(item.fields.origin) } : {}),
            next: triageNext(item, group),
        });
    }

    return rows;
}

export function itemIds(values: string[]): ItemId[] {
    return values.map(asItemId);
}

/**
 * What the widget counts per project (P8 decision 2): items to triage, items reopened, items an agent fixed that wait for
 * the owner's confirm (P18), outside changes held.
 */
export interface ProjectCounts {
    project: string;
    spotted: number;
    reopened: number;
    fixed: number;
    held: number;
}

/** One pass over the items and one over the pairings; projects with nothing to count are left out. */
export function projectCounts(db: Database): ProjectCounts[] {
    const byProject = new Map<string, ProjectCounts>();
    const row = (project: string): ProjectCounts => {
        let counts = byProject.get(project);

        if (counts === undefined) {
            counts = { project, spotted: 0, reopened: 0, fixed: 0, held: 0 };
            byProject.set(project, counts);
        }

        return counts;
    };

    for (const r of db
        .query<{ project: string; spotted: number; reopened: number; fixed: number }, []>(
            "SELECT project, SUM(state = 'spotted') AS spotted, SUM(state = 'reopened') AS reopened, SUM(state = 'fixed') AS fixed FROM items WHERE state IN ('spotted', 'reopened', 'fixed') GROUP BY project"
        )
        .all()) {
        Object.assign(row(r.project), { spotted: r.spotted, reopened: r.reopened, fixed: r.fixed });
    }

    for (const r of db
        .query<{ project: string; held: number }, []>(
            "SELECT i.project AS project, COUNT(*) AS held FROM pairings p JOIN items i ON i.id = p.item WHERE p.state = 'held' GROUP BY i.project"
        )
        .all()) {
        row(r.project).held = r.held;
    }

    return [...byProject.values()].sort((a, b) => a.project.localeCompare(b.project));
}
