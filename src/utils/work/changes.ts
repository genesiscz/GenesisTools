/**
 * The changes feed: the journal across projects, newest first, each change with one summary line. The CLI's log
 * lines and this feed use the same summary.
 */
import type { Database } from "bun:sqlite";
import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import type { Change } from "./model/change";
import { journalHead, rowToChange } from "./store/rows";

export interface ChangeRow {
    seq: number;
    ts: string;
    item: string;
    project: string;
    kind: string;
    /** Who made it: "owner", a session title, or a harness. */
    actor: string;
    /** The surface an owner wrote at (web, hub, widget), or the harness of an agent. */
    surface?: string;
    request?: string;
    summary: string;
    data?: unknown;
}

export interface ChangesQuery {
    project?: string;
    projects?: string[];
    item?: string;
    /** "owner", a session id, a session title or a harness. */
    actor?: string;
    kinds?: string[];
    /** After this seq (a number), or at or after this time (an ISO string). */
    since?: number | string;
    /** Before this seq. */
    before?: number;
    /** With `since` and no `before`: the oldest matches first, for a reader that reads on from `head`. */
    follow?: boolean;
    /** 100 when absent, 500 at most. */
    limit?: number;
}

export interface ChangesResult {
    changes: ChangeRow[];
    /**
     * The cursor for the next `since`: the newest seq of the journal. When a `follow` read is cut at its limit, the newest
     * seq it gave, so the next read carries on there.
     */
    head: number;
}

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

/** The words after the kind in one log line: a state move, a text, a link, a log result or a title. */
export function changeSummary(change: Change): string {
    const p = change.payload;

    if (p === null || typeof p !== "object") {
        return "";
    }

    const read = (key: string): unknown => Reflect.get(p, key);

    if (change.kind === "comment-deleted" || read("deleted") === true) {
        return `  comment ${String(read("comment") ?? read("id"))} deleted`;
    }

    const pointer = read("pointer");

    if (pointer !== null && typeof pointer === "object") {
        const kind = Reflect.get(pointer, "kind");
        const target = Reflect.get(pointer, "target");

        if (typeof kind === "string" && typeof target === "string") {
            return `  ${kind} ${target}`;
        }
    }

    const from = read("from");
    const to = read("to");

    if (typeof from === "string" && typeof to === "string") {
        const why = read("why");
        return `  ${from} → ${to}${typeof why === "string" ? `: ${why}` : ""}`;
    }

    const text = read("text");

    if (typeof text === "string") {
        const edited = read("edited");
        return `  ${text.slice(0, 100)}${typeof edited === "string" ? `  (edited ${formatLocalDateTimeStamp(edited, { seconds: false })})` : ""}`;
    }

    const kind = read("kind");

    if (typeof kind === "string" && typeof to === "string") {
        return `  ${kind} ${to}`;
    }

    const result = read("result");

    if (typeof result === "string") {
        const measured = read("measured");
        return `  ${result}${typeof measured === "string" ? ` (${measured})` : ""}`;
    }

    const title = read("title");
    return typeof title === "string" ? `  ${title}` : "";
}

/** The name of who made a change. */
export function actorLabel(actor: Change["actor"]): string {
    return actor.kind === "owner" ? "owner" : (actor.sessionTitle ?? actor.sessionId ?? actor.harness);
}

type StoredChange = Parameters<typeof rowToChange>[0] & { project: string | null };

/** The journal, newest first, filtered by project, item, actor, kind and a seq or time window. */
export function changesFeed(db: Database, query: ChangesQuery = {}): ChangesResult {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    const projects = [...(query.project !== undefined ? [query.project] : []), ...(query.projects ?? [])];

    if (projects.length > 0) {
        clauses.push(`i.project IN (${projects.map(() => "?").join(", ")})`);
        params.push(...projects);
    }

    if (query.item !== undefined) {
        clauses.push("c.item = ?");
        params.push(query.item);
    }

    if (query.kinds !== undefined && query.kinds.length > 0) {
        clauses.push(`c.kind IN (${query.kinds.map(() => "?").join(", ")})`);
        params.push(...query.kinds);
    }

    if (query.actor !== undefined) {
        clauses.push(
            `(? = 'owner' AND json_extract(c.actor, '$.kind') = 'owner'
              OR json_extract(c.actor, '$.sessionId') = ? OR json_extract(c.actor, '$.sessionTitle') = ?
              OR json_extract(c.actor, '$.harness') = ?)`
        );
        params.push(query.actor, query.actor, query.actor, query.actor);
    }

    if (typeof query.since === "number") {
        clauses.push("c.seq > ?");
        params.push(query.since);
    } else if (typeof query.since === "string") {
        clauses.push("c.ts >= ?");
        params.push(query.since);
    }

    if (query.before !== undefined) {
        clauses.push("c.seq < ?");
        params.push(query.before);
    }

    // Read before the rows and bounding them, so the cursor never passes a change written in between.
    const head = journalHead(db);
    clauses.push("c.seq <= ?");
    params.push(head);
    // A reader that follows the journal takes the oldest matches after `since`; newest first would skip the rest.
    const forward = query.follow === true && query.since !== undefined && query.before === undefined;
    const limit = Math.max(1, Math.min(MAX_LIMIT, Math.trunc(query.limit ?? DEFAULT_LIMIT)));
    const where = ` WHERE ${clauses.join(" AND ")}`;
    const rows = db
        .query<StoredChange, (string | number)[]>(
            `SELECT c.*, i.project AS project FROM changes c LEFT JOIN items i ON i.id = c.item${where}
             ORDER BY c.seq ${forward ? "ASC" : "DESC"} LIMIT ?`
        )
        .all(...params, limit);

    if (forward) {
        rows.reverse();
    }

    return {
        changes: rows.map((row) => {
            const change = rowToChange(row);
            return {
                seq: change.seq,
                ts: change.ts,
                item: change.item,
                project: row.project ?? "",
                kind: change.kind,
                actor: actorLabel(change.actor),
                surface: change.actor.harness,
                ...(change.request !== undefined && change.request !== null ? { request: change.request } : {}),
                summary: `${change.kind}${changeSummary(change)}`,
                ...(change.payload !== undefined && change.payload !== null ? { data: change.payload } : {}),
            };
        }),
        head: forward && rows.length === limit ? rows[0].seq : head,
    };
}
