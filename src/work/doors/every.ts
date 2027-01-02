/**
 * The reads that mean every project when they name none. With a project bound to a server, "every project" lives in
 * more than one store: each store is asked for its own projects, and the answers make one reply. Reads only.
 */
import { mapPool } from "@genesiscz/utils/async";
import {
    errorDiagnostic,
    failReply,
    infoDiagnostic,
    okReply,
    type Reply,
    warningDiagnostic,
} from "@genesiscz/utils/output/reply";
import type { WorkMethodName } from "@genesiscz/utils/work/api";
import type { WorkDoorCall } from "@genesiscz/utils/work/door";
import { ITEM_STATES, type ItemState } from "@genesiscz/utils/work/model/vocab";
import { withWorkDb } from "@genesiscz/utils/work/store/db";
import { blockersFrom } from "@genesiscz/utils/work/store/view";
import { storeCursor } from "@genesiscz/utils/work/store-cursor";
import {
    changesResultSchema,
    countResultSchema,
    facetsSchema,
    listRowSchema,
    outlineResultSchema,
    sessionsResultSchema,
    sprintsResultSchema,
    tagsResultSchema,
    triageRowSchema,
    triggersResultSchema,
    watchingResultSchema,
} from "@genesiscz/utils/work/wire";
import { z } from "zod";
import { LOCAL_STORE, loadStores, type StoresFile } from "../lib/stores";
import { remoteDoor } from "./remote";
import { routeOf, type StoreRoute } from "./route";
import { callWorkHere } from "./service";

/** One answer of one store, and which of the projects in it that store speaks for. */
interface Answer {
    data: unknown;
    local: boolean;
    store: string;
    owns: (project: string) => boolean;
    /** Only from this machine's store: the reads of its old copies of bound projects, to take off `data`. */
    taken: unknown[];
}

interface Ask {
    method: WorkMethodName;
    params: unknown;
}

/**
 * How this machine's store, which can hold an old copy of a bound project, answers for its own projects only.
 * `rows`: the merge drops rows by their project. `hide`: the read itself leaves the old copies out. `narrow`: the
 * ask names the own projects. `subtract`: the whole answer, less what `asks` read about the old copies.
 */
type LocalPart =
    | { kind: "rows" }
    | { kind: "hide" }
    | { kind: "narrow" }
    | { kind: "subtract"; asks(params: unknown, foreign: string[]): Ask[]; reads(data: unknown): boolean };

interface EveryRead {
    every(params: unknown): boolean;
    local: LocalPart;
    /** The asks that give a server's answer about these projects only. Absent: one ask, as for a whole store. */
    only?(params: unknown, projects: string[]): unknown[];
    /** The params of one store, from a call whose params name more than one. */
    perStore?(params: unknown, store: string): unknown;
    /** The ask of a whole store, when it is not the caller's params as they are. */
    whole?(params: unknown): unknown;
    /** The merge needs every row of each store, not one page: each ask is read to its end. */
    paged?(params: unknown): boolean;
    reads(data: unknown): boolean;
    /** `answers` hold at least one entry, and each passed `reads`. */
    merge(answers: Answer[], params: unknown): unknown;
}

/** A read the merged answers cannot give, such as a cursor that no store holds. */
class Refused extends Error {
    constructor(readonly diagnostic: Reply<unknown>["diagnostics"][number]) {
        super(diagnostic.message);
    }
}

type Part<T, K = never> = Omit<Answer, "data" | "taken"> & { data: T; taken: K[] };

function guard<T>(schema: z.ZodType<T>) {
    // A check, not a parse: the data goes on as the store gave it, with the fields a newer server adds.
    return (data: unknown): data is T => schema.safeParse(data).success;
}

function everyRead<T, K = never>(
    spec: Omit<EveryRead, "reads" | "merge" | "local"> & {
        result: z.ZodType<T>;
        local:
            | Exclude<LocalPart, { kind: "subtract" }>
            | { kind: "subtract"; result: z.ZodType<K>; asks: (params: unknown, foreign: string[]) => Ask[] };
        merge(parts: Part<T, K>[], params: unknown): T;
    }
): EveryRead {
    const { result, merge, local, ...rest } = spec;
    const is = guard(result);
    const isTaken = local.kind === "subtract" ? guard(local.result) : undefined;

    return {
        ...rest,
        local: local.kind === "subtract" ? { kind: "subtract", asks: local.asks, reads: guard(local.result) } : local,
        reads: is,
        merge: (answers, params) =>
            merge(
                answers.flatMap(({ data, taken, ...answer }) =>
                    is(data)
                        ? [{ ...answer, data, taken: taken.filter((one): one is K => isTaken?.(one) === true) }]
                        : []
                ),
                params
            ),
    };
}

function fieldOf(params: unknown, key: string): unknown {
    return params !== null && typeof params === "object" && Object.hasOwn(params, key)
        ? Reflect.get(params, key)
        : undefined;
}

function absent(params: unknown, ...keys: string[]): boolean {
    return keys.every((key) => {
        const value = fieldOf(params, key);
        return value === undefined || (Array.isArray(value) ? value.length === 0 : String(value).trim() === "");
    });
}

function without(params: unknown, ...keys: string[]): Record<string, unknown> {
    const entries = params !== null && typeof params === "object" ? Object.entries(params) : [];
    return Object.fromEntries(entries.filter(([key]) => !keys.includes(key)));
}

/** `outline` and `facets`: no project and no root; `all` switches a `projects` list off. */
function everyTree(params: unknown): boolean {
    return absent(params, "project", "root") && (fieldOf(params, "all") === true || absent(params, "projects"));
}

function onlyTree(params: unknown, projects: string[]): unknown[] {
    return [{ ...without(params, "project", "root", "all"), projects }];
}

/** The page size of `list`, the largest the store gives. */
const PAGE = 5000;

type Outline = z.infer<typeof outlineResultSchema>;
type OutlineNode = Outline["nodes"][number];

/** The store's own limit when a call gives none. */
const OUTLINE_LIMIT = 5000;

/** The nodes of the store's own projects. What hung below another node goes up to that node's place. */
function ownNodes(nodes: OutlineNode[], owns: Answer["owns"]): OutlineNode[] {
    const places = new Map<string, { key: string; above: string | null; depth: number }>();
    const kept: OutlineNode[] = [];

    for (const node of nodes) {
        const cut = node.key.lastIndexOf(">");
        const parent = cut === -1 ? undefined : places.get(node.key.slice(0, cut));

        if (!owns(node.project)) {
            places.set(node.key, parent ?? { key: "", above: null, depth: -1 });
            continue;
        }

        const last = node.key.slice(cut + 1);
        const placed =
            parent === undefined
                ? node
                : {
                      ...node,
                      key: parent.key === "" ? last : `${parent.key}>${last}`,
                      above: parent.above,
                      depth: parent.depth + 1,
                  };
        places.set(node.key, { key: placed.key, above: last, depth: placed.depth });
        kept.push(placed);
    }

    return kept;
}

/** The project nodes in the order one store gives them, then the limit over all of them. */
function mergeOutline(parts: { data: Outline; owns: Answer["owns"] }[], params: unknown): Outline {
    const groups: OutlineNode[][] = [];

    for (const part of parts) {
        for (const node of ownNodes(part.data.nodes, part.owns)) {
            const group = groups.at(-1);

            if (node.depth === 0 || group === undefined) {
                groups.push([node]);
            } else {
                group.push(node);
            }
        }
    }

    groups.sort(([a], [b]) => ((a?.project ?? "") < (b?.project ?? "") ? -1 : 1));

    const limit = Number(fieldOf(params, "limit") ?? OUTLINE_LIMIT);
    const nodes: OutlineNode[] = [];
    let items = 0;
    let cut = false;

    for (const node of groups.flat()) {
        if (node.type !== "project") {
            if (items >= limit) {
                cut = true;
                break;
            }

            items += 1;
        }

        nodes.push(node);
    }

    // A project node with nothing left below it says nothing.
    if (cut && nodes.at(-1)?.type === "project") {
        nodes.pop();
    }

    const deeper = parts.some((part) => part.data.deeper === true);
    return {
        nodes,
        truncated: cut || parts.some((part) => part.data.truncated),
        ...(deeper ? { deeper } : {}),
    };
}

/**
 * Adds counts by name. With `fold`, names that differ in case are one, spelled as the most items spell it: so the
 * store counts tags, assignees and whom an item waits for.
 */
function summed(entries: [string, number][], fold: (name: string) => string = (name) => name): [string, number][] {
    const groups = new Map<string, Map<string, number>>();

    for (const [name, count] of entries) {
        const forms = groups.get(fold(name)) ?? new Map<string, number>();
        forms.set(name, (forms.get(name) ?? 0) + count);
        groups.set(fold(name), forms);
    }

    const byCount = (a: [string, number], b: [string, number]) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1);

    return [...groups.values()]
        .map((forms): [string, number] => [
            [...forms].sort(byCount)[0]?.[0] ?? "",
            [...forms.values()].reduce((sum, count) => sum + count, 0),
        ])
        .sort(byCount);
}

const lower = (name: string) => name.toLowerCase();

function mergeFacets(parts: { data: z.infer<typeof facetsSchema> }[]): z.infer<typeof facetsSchema> {
    const all = parts.map((part) => part.data);
    const counts = (
        key: "projects" | "states" | "types" | "severities" | "waiting" | "assignees" | "mentioned",
        fold?: (name: string) => string
    ) =>
        Object.fromEntries(
            summed(
                all.flatMap((data) => Object.entries(data[key] ?? {})),
                fold
            )
        );

    return {
        projects: counts("projects"),
        states: counts("states"),
        types: counts("types"),
        severities: counts("severities"),
        tags: summed(
            all.flatMap((data) => data.tags.map((row): [string, number] => [row.tag, row.count])),
            lower
        ).map(([tag, count]) => ({ tag, count })),
        workers: summed(
            all.flatMap((data) => data.workers.map((row): [string, number] => [row.worker, row.count]))
        ).map(([worker, count]) => ({ worker, count })),
        waiting: counts("waiting", lower),
        assignees: counts("assignees", lower),
        mentioned: counts("mentioned"),
    };
}

type TagRow = z.infer<typeof tagsResultSchema>["tags"][number];

/** One row of one tag from two asks, which counted different items. */
function joinedTag(a: TagRow, b: TagRow): TagRow {
    // The spelling and the registry facts: a saved row first, then the one more items use.
    const [first, second] = (Number(b.saved) - Number(a.saved) || b.usages - a.usages) > 0 ? [b, a] : [a, b];
    const color = first.color ?? second.color;
    const note = first.note ?? second.note;
    const spellings = new Set([...a.variants, ...b.variants, a.name, b.name]);
    spellings.delete(first.name);

    return {
        name: first.name,
        saved: a.saved || b.saved,
        scope: a.scope === "" || b.scope === "" ? "" : first.scope,
        ...(color !== undefined ? { color } : {}),
        ...(note !== undefined ? { note } : {}),
        usages: a.usages + b.usages,
        open: a.open + b.open,
        variants: [...spellings].sort(),
        projects: [...new Set([...a.projects, ...b.projects])].sort(),
    };
}

/** The columns of a `list` row when the call asks for none; the second set is that of `--order updated`. */
const PLAIN_COLUMNS = [
    "ref",
    "state",
    "type",
    "severity",
    "worker",
    "assignee",
    "title",
    "project",
    "slot",
    "outsideBlockers",
];
const UPDATED_COLUMNS = ["ref", "state", "type", "severity", "worker", "title", "project", "slot", "updated"];

/** A row with the sort columns that `withColumns` asked for. */
type ListRow = z.infer<typeof listRowSchema> & { created?: string };

function listColumns(params: unknown): string[] {
    const fields = fieldOf(params, "fields");

    if (Array.isArray(fields)) {
        return fields.map(String);
    }

    return fieldOf(params, "order") === "updated" ? UPDATED_COLUMNS : PLAIN_COLUMNS;
}

const compare = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1);
/** A row with no value sorts last, as the store sorts it. */
const emptyLast = (a: string | undefined, b: string | undefined) =>
    Number(a === undefined) - Number(b === undefined) || compare(a ?? "", b ?? "");
const byCreated = (a: ListRow, b: ListRow) =>
    compare(a.created ?? "", b.created ?? "") || compare(a.ref ?? "", b.ref ?? "");

/** The order of the store's `list`, over rows of several stores. */
const LIST_ORDERS: Record<string, (a: ListRow, b: ListRow) => number> = {
    created: byCreated,
    rank: (a, b) => emptyLast(a.rank, b.rank) || byCreated(a, b),
    due: (a, b) => emptyLast(a.due, b.due) || byCreated(a, b),
    updated: (a, b) => compare(b.updated ?? "", a.updated ?? "") || compare(b.ref ?? "", a.ref ?? ""),
};

function mergeList(parts: Part<ListRow[]>[], params: unknown): ListRow[] {
    const asked = String(fieldOf(params, "order") ?? "created");
    // `top` reads the manual order, whatever else is asked, except the last change first.
    const order = fieldOf(params, "top") === true && asked !== "updated" ? "rank" : asked;
    const rows = parts.flatMap((part) => part.data).sort(LIST_ORDERS[order] ?? byCreated);
    const after = fieldOf(params, "after");
    let from = 0;

    if (after !== undefined) {
        const at = rows.findIndex((row) => row.ref === after);

        if (at === -1) {
            throw new Refused(errorDiagnostic("NOT_FOUND", `No item ${String(after)}.`));
        }

        from = at + 1;
    }

    const columns = [...listColumns(params), "pairings"];
    return rows
        .slice(from, from + Number(fieldOf(params, "limit") ?? 500))
        .map((row) =>
            Object.fromEntries(
                Object.entries(row).filter(([key, value]) => value !== undefined && columns.includes(key))
            )
        );
}

type TriageRows = z.infer<typeof triageRowSchema>[];

/** Each store gives the open states first, then what awaits the owner, both oldest first. */
function mergeTriage(parts: Part<TriageRows, TriageRows>[]): TriageRows {
    return parts
        .flatMap((part) => {
            const old = new Set(part.taken.flatMap((rows) => rows.map((row) => row.ref)));
            return part.data.filter((row) => !old.has(row.ref));
        })
        .sort((a, b) => Number(a.state === "fixed") - Number(b.state === "fixed") || compare(a.createdTs, b.createdTs));
}

type Sessions = z.infer<typeof sessionsResultSchema>;
type SessionRow = Sessions["sessions"][number];

/** One row of one session from two reads, which counted different items. */
function joinedSession(a: SessionRow, b: SessionRow): SessionRow {
    return {
        ...a,
        harnessLabel: a.harnessLabel ?? b.harnessLabel,
        title: a.title ?? b.title,
        project: a.project ?? b.project,
        model: a.model ?? b.model,
        lastAt: a.lastAt >= b.lastAt ? a.lastAt : b.lastAt,
        live: a.live === true || b.live === true ? true : (a.live ?? b.live),
        items: a.items + b.items,
        projects: [...new Set([...a.projects, ...b.projects])].sort(),
    };
}

function mergeSessions(parts: Part<Sessions, Sessions>[], params: unknown): Sessions {
    const rows = new Map<string, SessionRow>();

    for (const part of parts) {
        const old = part.taken.flatMap((read) => read.sessions);

        for (const row of part.data.sessions) {
            const copies = old.filter((other) => other.sessionId === row.sessionId);
            const gone = new Set(copies.flatMap((other) => other.projects));
            const own = {
                ...row,
                // A write can land between the two reads, so the copies can count more than the row.
                items: Math.max(0, row.items - copies.reduce((sum, other) => sum + other.items, 0)),
                projects: row.projects.filter((project) => !gone.has(project)),
            };
            const held = rows.get(row.sessionId);
            rows.set(row.sessionId, held === undefined ? own : joinedSession(held, own));
        }
    }

    const sessions = [...rows.values()].sort(
        (a, b) => Number(b.live === true) - Number(a.live === true) || compare(b.lastAt, a.lastAt)
    );
    const limit = Number(fieldOf(params, "limit") ?? 100);
    return {
        sessions: sessions.slice(0, limit),
        truncated: sessions.length > limit || parts.some((part) => part.data.truncated),
    };
}

type Tags = z.infer<typeof tagsResultSchema>;

/** This machine's rows less what its old copies count; a row that only they hold up goes. */
function ownTags(part: Part<Tags, Tags>, foreign: (project: string) => boolean): TagRow[] {
    const old = part.taken.flatMap((read) => read.tags);

    return part.data.tags.flatMap((row) => {
        const copies = old.filter((other) => lower(other.name) === lower(row.name));
        // A write can land between the two reads, so the copies can count more than the row.
        const usages = Math.max(0, row.usages - copies.reduce((sum, other) => sum + other.usages, 0));
        const bare = !row.saved && row.color === undefined && row.note === undefined;

        if ((row.scope !== "" && foreign(row.scope)) || (row.usages > 0 && usages === 0 && bare)) {
            return [];
        }

        return [
            {
                ...row,
                usages,
                open: Math.max(0, row.open - copies.reduce((sum, other) => sum + other.open, 0)),
                projects: row.projects.filter((project) => !foreign(project)),
            },
        ];
    });
}

function mergeTags(parts: Part<Tags, Tags>[], params: unknown): Tags {
    const rows = new Map<string, TagRow>();

    for (const part of parts) {
        for (const row of part.local ? ownTags(part, (project) => !part.owns(project)) : part.data.tags) {
            const held = rows.get(lower(row.name));
            rows.set(lower(row.name), held === undefined ? row : joinedTag(held, row));
        }
    }

    const tags = [...rows.values()].sort(
        (a, b) =>
            Number(b.saved) - Number(a.saved) ||
            b.usages - a.usages ||
            a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
    );
    const limit = fieldOf(params, "limit");
    return { tags: limit === undefined ? tags : tags.slice(0, Number(limit)) };
}

type Changes = z.infer<typeof changesResultSchema>;
type ChangeRow = Changes["changes"][number];

/** A seq is a number of one store, so a plain one is read from that store alone, as before. */
function plainSeq(value: unknown): boolean {
    return typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value));
}

/** `since` and `before` of one store, from a cursor of several; a time goes to each as it is. */
function changesOfStore(params: unknown, store: string): Record<string, unknown> {
    const own = without(params);

    for (const key of ["since", "before"]) {
        const cursor = storeCursor(own[key]);

        if (cursor === undefined) {
            continue;
        }

        const seq = cursor.get(store);

        if (seq === undefined) {
            // A follow read has no earlier position in this store, so it starts at the first change. Newest first
            // would give the last page and move the cursor past all that is older.
            if (key === "since" && own.follow === true && own.before === undefined) {
                own[key] = 0;
            } else {
                delete own[key];
            }
        } else {
            own[key] = seq;
        }
    }

    return own;
}

/**
 * One feed by time. Each store's rows are taken in the order of its own seq, so what a cut leaves of a store is the
 * end of its list, and one cursor per store says where to read on.
 */
function mergeChanges(parts: Part<Changes>[], params: unknown): Changes {
    const follow = fieldOf(params, "follow") === true && !absent(params, "since") && absent(params, "before");
    const limit = Math.min(500, Math.max(1, Number(fieldOf(params, "limit") ?? 100)));
    const lists = parts.map((part) => ({
        store: part.store,
        head: part.data.head,
        rows: follow ? [...part.data.changes].reverse() : part.data.changes,
        taken: 0,
    }));
    const picked: ChangeRow[] = [];

    while (picked.length < limit) {
        let next: (typeof lists)[number] | undefined;

        for (const list of lists) {
            const row = list.rows[list.taken];
            const best = next?.rows[next.taken];

            if (row !== undefined && (best === undefined || (follow ? row.ts < best.ts : row.ts > best.ts))) {
                next = list;
            }
        }

        const row = next?.rows[next.taken];

        if (next === undefined || row === undefined) {
            break;
        }

        picked.push({ ...row, store: next.store });
        next.taken += 1;
    }

    // A store that gave no answer keeps the cursor it came with, so nothing of it is skipped.
    const heads: Record<string, number> = Object.fromEntries(storeCursor(fieldOf(params, "since")) ?? []);
    const befores: Record<string, number> = Object.fromEntries(storeCursor(fieldOf(params, "before")) ?? []);

    for (const list of lists) {
        const last = list.rows[list.taken - 1]?.seq;
        const first = list.rows[0]?.seq;
        const cut = follow && list.taken < list.rows.length;
        heads[list.store] = cut ? (last ?? (first ?? 1) - 1) : list.head;
        befores[list.store] = last ?? (first === undefined ? 1 : first + 1);
    }

    return {
        changes: follow ? picked.reverse() : picked,
        head: heads[LOCAL_STORE] ?? lists[0]?.head ?? 0,
        heads,
        ...(follow ? {} : { befores }),
    };
}

const perProject = (_params: unknown, projects: string[]) => projects.map((project) => ({ project }));
const listLike = (params: unknown, projects: string[]) => [{ ...without(params, "after"), projects }];
const everyList = (params: unknown) => absent(params, "project", "projects", "under", "spottedIn");

export const EVERY_PROJECT_READS: Partial<Record<WorkMethodName, EveryRead>> = {
    changes: everyRead({
        result: changesResultSchema,
        every: (params) =>
            absent(params, "project", "projects", "item") &&
            !plainSeq(fieldOf(params, "since")) &&
            !plainSeq(fieldOf(params, "before")),
        local: { kind: "hide" },
        only: (params, projects) => [{ ...without(params), projects }],
        perStore: changesOfStore,
        merge: mergeChanges,
    }),
    list: everyRead({
        result: z.array(listRowSchema),
        // The cursor pages by creation order only; the store refuses it with the updated order.
        every: (params) => everyList(params) && (absent(params, "after") || fieldOf(params, "order") !== "updated"),
        local: { kind: "narrow" },
        only: (params, projects) => listLike(withColumns(params), projects),
        whole: (params) => without(withColumns(params), "after"),
        paged: (params) => !absent(params, "after"),
        merge: mergeList,
    }),
    count: everyRead({
        result: countResultSchema,
        every: everyList,
        local: { kind: "narrow" },
        only: (params, projects) => [{ ...without(params), projects }],
        merge: (parts) => ({ count: parts.reduce((sum, part) => sum + part.data.count, 0) }),
    }),
    // `triage` and `sessions` take one project only, and their rows or counts do not all say which one.
    triage: everyRead({
        result: z.array(triageRowSchema),
        every: (params) => absent(params, "project"),
        local: {
            kind: "subtract",
            result: z.array(triageRowSchema),
            asks: (_params, foreign) => foreign.map((project) => ({ method: "triage", params: { project } })),
        },
        only: perProject,
        merge: mergeTriage,
    }),
    sessions: everyRead({
        result: sessionsResultSchema,
        every: (params) => absent(params, "project"),
        local: {
            kind: "subtract",
            result: sessionsResultSchema,
            asks: (params, foreign) =>
                foreign.map((project) => ({
                    method: "sessions",
                    params: { ...without(params, "q", "live"), project, limit: 500 },
                })),
        },
        only: (params, projects) => projects.map((project) => ({ ...without(params), project })),
        merge: mergeSessions,
    }),
    // This machine's triggers all stay: its daemon runs them, also those of an old copy.
    triggers: everyRead({
        result: triggersResultSchema,
        every: (params) => absent(params, "project", "item"),
        local: { kind: "rows" },
        merge: (parts) => {
            // This machine's answer is first: its kinds, settings and schedule are the ones that run.
            const rows = parts.flatMap((part) => part.data.rows.filter((row) => part.local || part.owns(row.project)));
            return { ...parts[0].data, rows };
        },
    }),
    watching: everyRead({
        result: watchingResultSchema,
        every: () => true,
        local: {
            kind: "subtract",
            result: z.array(listRowSchema),
            asks: (_params, foreign) => [
                { method: "list", params: { projects: foreign, snoozed: "show", fields: ["ref"] } },
            ],
        },
        merge: (parts) => ({
            items: [
                ...new Set(
                    parts.flatMap((part) => {
                        const old = new Set(part.taken.flatMap((rows) => rows.map((row) => row.ref)));
                        return part.data.items.filter((ref) => !old.has(ref));
                    })
                ),
            ],
        }),
    }),
    outline: everyRead({
        result: outlineResultSchema,
        every: everyTree,
        local: { kind: "hide" },
        only: onlyTree,
        // Every store groups by project, also with all: false, which alone gives a flat tree.
        whole: (params) => ({ ...without(params, "all", "projects"), all: true }),
        merge: mergeOutline,
    }),
    facets: everyRead({
        result: facetsSchema,
        every: everyTree,
        local: { kind: "hide" },
        only: onlyTree,
        merge: mergeFacets,
    }),
    // `tags` takes one project only, and its counts do not say which project they come from.
    tags: everyRead({
        result: tagsResultSchema,
        every: (params) => absent(params, "project"),
        local: {
            kind: "subtract",
            result: tagsResultSchema,
            // `all`: a tag that is not saved in that project still counts items there.
            asks: (params, foreign) =>
                foreign.map((project) => ({
                    method: "tags",
                    params: { ...without(params, "limit"), all: true, project },
                })),
        },
        only: (params, projects) => projects.map((project) => ({ ...without(params, "limit"), project })),
        // The limit holds for the merged list: a tag low in two stores can be high in the sum.
        whole: (params) => without(params, "limit"),
        merge: mergeTags,
    }),
    sprints: everyRead({
        result: sprintsResultSchema,
        every: (params) => absent(params, "project", "projects"),
        local: { kind: "rows" },
        only: (params, projects) => [{ ...without(params, "project"), projects }],
        merge: (parts) => ({
            today: parts[0]?.data.today ?? "",
            sprints: parts
                .flatMap((part) => part.data.sprints.filter((sprint) => part.owns(sprint.project)))
                // Each part is in the store's order within a project, and a project is in one part.
                .sort((a, b) => compare(a.project, b.project)),
        }),
    }),
    projects: everyRead({
        result: z.array(z.string()),
        every: () => true,
        local: { kind: "rows" },
        merge: (parts) => [...new Set(parts.flatMap((part) => part.data.filter(part.owns)))].sort(),
    }),
};

/** The columns to show, and those the merged order and the cursor need. */
function withColumns(params: unknown): Record<string, unknown> {
    const fields = [...new Set([...listColumns(params), "ref", "created", "updated", "rank", "due"])];
    return { ...without(params), fields };
}

type Options = WorkDoorCall & { quiet?: boolean };

/** A store to ask: its route, and for a server the projects bound to it. */
type Target =
    | { name: typeof LOCAL_STORE; route: { kind: "local" } }
    | { name: string; route: Exclude<StoreRoute, { kind: "local" }>; bound: string[] };

/** This machine's store, then each store that a project is bound to. */
function targetsOf(file: StoresFile): Target[] {
    const servers = new Map<string, Extract<Target, { bound: string[] }>>();

    for (const project of Object.keys(file.projects).sort()) {
        const route = routeOf({ project }, file);

        if (route.kind === "local") {
            continue;
        }

        const held = servers.get(route.name);

        if (held === undefined) {
            servers.set(route.name, { name: route.name, route, bound: [project] });
        } else {
            held.bound.push(project);
        }
    }

    return [{ name: LOCAL_STORE, route: { kind: "local" } }, ...servers.values()];
}

/** What one store gave: its answers, or why its projects are not in the reply. */
type Asked =
    | { answers: Answer[]; diagnostics: Reply<unknown>["diagnostics"] }
    | { failed: Reply<unknown>["diagnostics"] };

type Call = (ask: Ask) => Promise<Reply<unknown>>;

/** Every row of a `list`, page by page from its cursor. */
async function allRows(call: Call, ask: Ask): Promise<Reply<unknown>> {
    const rows: unknown[] = [];
    let after: string | undefined;

    for (;;) {
        const params = { ...without(ask.params), limit: PAGE, ...(after !== undefined ? { after } : {}) };
        const reply = await call({ method: ask.method, params });
        const page = z.array(z.looseObject({ ref: z.string() })).safeParse(reply.ok ? reply.data : undefined);

        if (!reply.ok || !page.success) {
            return reply;
        }

        rows.push(...page.data);
        after = page.data.at(-1)?.ref;

        if (page.data.length < PAGE) {
            return { ...reply, data: rows };
        }
    }
}

async function askStore(
    { method, read, params, file }: { method: WorkMethodName; read: EveryRead; params: unknown; file: StoresFile },
    target: Target,
    options: Options
): Promise<Asked> {
    const { route } = target;

    if (route.kind === "broken") {
        return { failed: [errorDiagnostic("STORE_UNBOUND", route.reason)] };
    }

    const owns = (project: string) => {
        const of = routeOf({ project }, file);
        return of.kind === "local" ? route.kind === "local" : of.name === target.name;
    };
    let hidden: string[] = [];
    const blockers =
        route.kind === "local" && BLOCKER_READS.has(method) ? await blockerStates(file, options) : undefined;
    const assumed = blockers?.states;
    const call: Call = (ask) =>
        route.kind === "server"
            ? remoteDoor(route).call(ask.method, ask.params, options)
            : callWorkHere(ask.method, ask.params, {
                  ...options,
                  hidden,
                  ...(assumed !== undefined ? { assumed } : {}),
              });
    const whole = read.whole === undefined ? params : read.whole(params);
    let asks = [whole];
    let taken: Ask[] = [];
    const paged = read.paged?.(params) === true;

    if ("bound" in target) {
        asks = read.only === undefined ? asks : read.only(params, target.bound);
    } else if (read.local.kind !== "rows") {
        const held = await call({ method: "projects", params: {} });
        const names = z.array(z.string()).safeParse(held.ok ? held.data : undefined);

        if (!names.success) {
            return { failed: held.diagnostics };
        }

        // The bound projects this machine still holds items of.
        const foreign = names.data.filter((project) => !owns(project));

        if (foreign.length > 0 && read.local.kind === "hide") {
            hidden = foreign;
        } else if (foreign.length > 0 && read.local.kind === "narrow") {
            // Hidden too: a row's child count would else count the old copies.
            hidden = foreign;
            const own = names.data.filter(owns);
            asks = own.length > 0 && read.only !== undefined ? read.only(params, own) : [];
        } else if (foreign.length > 0 && read.local.kind === "subtract") {
            taken = read.local.asks(params, foreign);
        }
    }

    const ofStore = read.perStore;

    if (ofStore !== undefined) {
        asks = asks.map((asked) => ofStore(asked, target.name));
    }

    const one = (ask: Ask) => (paged || ask.method === "list" ? allRows(call, ask) : call(ask));
    const [replies, old] = await Promise.all([
        Promise.all(asks.map((asked) => (paged ? one({ method, params: asked }) : call({ method, params: asked })))),
        Promise.all(taken.map(one)),
    ]);
    const all = [...replies, ...old];
    const failed = all.find((reply) => !reply.ok);

    if (failed !== undefined) {
        return { failed: failed.diagnostics };
    }

    const data = replies.flatMap((reply): unknown[] => (reply.ok ? [reply.data] : []));
    const less = old.flatMap((reply): unknown[] => (reply.ok ? [reply.data] : []));

    if (!data.every(read.reads) || (read.local.kind === "subtract" && !less.every(read.local.reads))) {
        return { failed: [errorDiagnostic("STORE_REPLY", "The reply does not have the shape of this method.")] };
    }

    return {
        answers: data.map((answer) => ({
            data: answer,
            local: route.kind === "local",
            store: target.name,
            owns,
            taken: less,
        })),
        diagnostics: [...replies.flatMap((reply) => reply.diagnostics), ...unreadNotes(blockers?.unread ?? [])],
    };
}

/** The warning for the stores whose blockers could not be asked; none when all answered. */
function unreadNotes(unread: string[]): Reply<unknown>["diagnostics"] {
    if (unread.length === 0) {
        return [];
    }

    return [
        warningDiagnostic(
            "STORE_MISSING",
            `No answer from the store ${unread.join(", ")}, so a blocker that it holds shows as this machine last saw it.`
        ),
    ];
}

/** How many blockers are asked of the servers at once. */
const BLOCKER_ASKS = 8;

/**
 * The projects whose items a read shows, or undefined when the params do not bound them. An outline also shows what
 * hangs below its projects, so it is not bounded by their names.
 */
function blockedScope(method: WorkMethodName, params: unknown): string[] | undefined {
    if (method === "outline" || fieldOf(params, "all") === true) {
        return undefined;
    }

    const several = fieldOf(params, "projects") ?? [];

    if (!Array.isArray(several)) {
        return undefined;
    }

    const project = fieldOf(params, "project");
    const named = [...(project === undefined ? [] : [project]), ...several].map(String);
    return named.length > 0 ? named : undefined;
}

/** The reads whose answer depends on whether a blocker is still open. */
const BLOCKER_READS: ReadonlySet<WorkMethodName> = new Set(["outline", "list", "count"]);

/**
 * The state each server holds for an item of its projects that blocks an open item here. This machine's copy of such
 * an item is old. A store that does not hold it, or does not answer, leaves the copy's state.
 */
async function blockerStates(
    file: StoresFile,
    options: Options,
    scope?: string[]
): Promise<{ states: Map<string, ItemState>; unread: string[] }> {
    const bound = targetsOf(file).flatMap((target) => ("bound" in target ? target.bound : []));
    const states = new Map<string, ItemState>();
    const unread = new Set<string>();

    if (bound.length === 0) {
        return { states, unread: [] };
    }

    const blockers = withWorkDb(undefined, (db) => blockersFrom(db, { projects: bound, blockedIn: scope }));
    await mapPool({
        items: blockers,
        jobs: BLOCKER_ASKS,
        task: async ({ id, project }) => {
            const route = routeOf({ project }, file);

            if (route.kind !== "server") {
                return;
            }

            const reply = await remoteDoor(route).call("show", { ref: id, section: "body" }, options);
            const shown = shownSchema.safeParse(reply.ok ? reply.data : undefined);

            if (shown.success) {
                states.set(id, shown.data.item.state);
            } else if (!reply.diagnostics.some((diagnostic) => diagnostic.code === "NOT_FOUND")) {
                unread.add(route.name);
            }
        },
    });

    return { states, unread: [...unread] };
}

const shownSchema = z.looseObject({ item: z.looseObject({ state: z.enum(ITEM_STATES) }) });

/**
 * The same for a read that goes to this machine's store alone (a named project of it): undefined when no blocker of
 * another store can matter.
 */
export function blockedReadHere(
    method: WorkMethodName,
    params: unknown,
    options: Options
): (() => Promise<Reply<unknown>>) | undefined {
    if (!BLOCKER_READS.has(method) || options.caller?.kind === "person") {
        return undefined;
    }

    const loaded = loadStores();

    if (loaded.kind === "broken" || targetsOf(loaded.file).length === 1) {
        return undefined;
    }

    return async () => {
        const { states, unread } = await blockerStates(loaded.file, options, blockedScope(method, params));
        const reply = await callWorkHere(method, params, { ...options, assumed: states });
        return { ...reply, diagnostics: [...reply.diagnostics, ...unreadNotes(unread)] };
    };
}

/**
 * The params of a call that goes to one store, when they hold a cursor of several: that store's number. A refusal when
 * the cursor has no entry of it.
 */
export function paramsOfStore(
    method: WorkMethodName,
    params: unknown,
    store: string
): { params: unknown } | Reply<never> {
    const ofStore = EVERY_PROJECT_READS[method]?.perStore;
    const cursors = ["since", "before"].flatMap((key) => storeCursor(fieldOf(params, key)) ?? []);

    if (ofStore === undefined || cursors.length === 0) {
        return { params };
    }

    if (cursors.some((cursor) => !cursor.has(store))) {
        return failReply(method, [
            errorDiagnostic("BAD_CURSOR", `The cursor has no entry of the store ${store}, which this call reads.`),
        ]);
    }

    return { params: ofStore(params, store) };
}

/** Each diagnostic once. The counts of the snoozed items that the stores left out make one note. */
function joinedNotes(diagnostics: Reply<unknown>["diagnostics"]): Reply<unknown>["diagnostics"] {
    const unique = new Map(diagnostics.map((diagnostic) => [`${diagnostic.code} ${diagnostic.message}`, diagnostic]));
    const snoozed = diagnostics.filter((diagnostic) => diagnostic.code === "SNOOZED_HIDDEN");

    if (snoozed.length < 2) {
        return [...unique.values()];
    }

    const count = snoozed.reduce((sum, diagnostic) => sum + Number.parseInt(diagnostic.message, 10), 0);
    return [
        ...[...unique.values()].filter((diagnostic) => diagnostic.code !== "SNOOZED_HIDDEN"),
        infoDiagnostic(
            "SNOOZED_HIDDEN",
            `${count} snoozed items are left out until the day; --snoozed show lists them.`
        ),
    ];
}

/**
 * The call over every store, or undefined when it goes to one: the method or its params do not mean every project, or
 * no project is bound to a server. A file that does not read is left to the one-store path, which refuses it.
 */
export function everyStoreRead(
    method: WorkMethodName,
    params: unknown,
    options: Options
): (() => Promise<Reply<unknown>>) | undefined {
    const read = EVERY_PROJECT_READS[method];

    // A person's call is an entry's: it is in its store already.
    if (read === undefined || options.caller?.kind === "person" || !read.every(params)) {
        return undefined;
    }

    const loaded = loadStores();

    if (loaded.kind === "broken") {
        return undefined;
    }

    const targets = targetsOf(loaded.file);

    if (targets.length === 1) {
        return undefined;
    }

    return async () => {
        const answers: Answer[] = [];
        const diagnostics: Reply<unknown>["diagnostics"] = [];
        const missing: Reply<unknown>["diagnostics"] = [];
        const asked = await Promise.all(
            targets.map(async (target) => {
                try {
                    return await askStore({ method, read, params, file: loaded.file }, target, options);
                } catch (error) {
                    const reason = error instanceof Error ? error.message : String(error);
                    return { failed: [errorDiagnostic("STORE_FAILED", reason)] };
                }
            })
        );

        for (const [index, result] of asked.entries()) {
            const target = targets[index];

            if ("failed" in result) {
                const which =
                    target && "bound" in target
                        ? `The store ${target.name} gave no answer, so its projects are missing: ${target.bound.join(", ")}.`
                        : "This machine's store gave no answer, so its projects are missing.";
                const why = result.failed.map((diagnostic) => diagnostic.message).join(" ");
                missing.push(warningDiagnostic("STORE_MISSING", `${which} ${why}`));
            } else {
                answers.push(...result.answers);
                diagnostics.push(...result.diagnostics);
            }
        }

        if (answers.length === 0) {
            return failReply(
                method,
                missing.map((diagnostic) => ({ ...diagnostic, severity: "error" }))
            );
        }

        try {
            const data = read.merge(answers, params);
            return okReply(method, data, { diagnostics: [...joinedNotes(diagnostics), ...missing] });
        } catch (error) {
            if (error instanceof Refused) {
                return failReply(method, [error.diagnostic, ...missing]);
            }

            throw error;
        }
    };
}
