/**
 * Which subjects of the journal each read shows, and the project it is held to. A query goes stale when a change
 * names one of its subjects, in its project or with no project. The names are the store's (`store/subjects.ts`).
 */
import type { WorkReadName } from "@app/work/ui/lib/api";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Reply } from "@genesiscz/utils/output/reply";
import type { SubjectName, WorkSubject } from "@genesiscz/utils/work/store/subjects";
import type { Query, QueryClient } from "@tanstack/react-query";

/** The first part of the key of every work query. */
export const WORK_QUERY_ROOT = "work";

type Params = Record<string, unknown>;

interface Shown {
    subjects: readonly SubjectName[];
    /** The one project the params hold the read to; absent when it can show others. */
    project?: string;
}

/** Every subject, written out so that the browser bundle needs no server code. */
const ALL: readonly SubjectName[] = [
    "items",
    "tree",
    "order",
    "comments",
    "log",
    "pairings",
    "watches",
    "pointers",
    "tags",
    "sprints",
    "settings",
];

const NOTHING: Shown = { subjects: [] };

/** The project of the params, unless another param widens the read beyond it. */
function held(params: Params, widens: readonly string[] = []): string | undefined {
    const open = widens.some((key) => params[key] !== undefined && params[key] !== false);
    return !open && typeof params.project === "string" ? params.project : undefined;
}

function shown(subjects: readonly SubjectName[], project?: string): Shown {
    return project === undefined ? { subjects } : { subjects, project };
}

/** A list that shows, filters or sorts by the update time, or filters by a mention, changes with every such write. */
function byUpdate(params: Params): boolean {
    return (
        params.since !== undefined ||
        params.until !== undefined ||
        params.about !== undefined ||
        params.order === "updated" ||
        (Array.isArray(params.fields) && params.fields.includes("updated"))
    );
}

const LIST_WIDENS = ["projects", "under", "spottedIn"] as const;

// Exhaustive on purpose: a new read method does not compile until somebody says what it shows.
const SHOWN: Record<WorkReadName, (params: Params) => Shown> = {
    list: (params) => shown(byUpdate(params) ? ALL : ["items", "tree", "order", "pairings"], held(params, LIST_WIDENS)),
    count: (params) => shown(byUpdate(params) ? ALL : ["items", "tree", "pairings"], held(params, LIST_WIDENS)),
    // Its rows show when each item changed last, and nearly every kind of write moves that time.
    outline: (params) => shown(ALL, held(params, ["projects", "all", "root"])),
    tree: (params) => shown(["items", "tree", "order", "pairings"], held(params, ["all"])),
    // The item page reads other projects too (blockers, members), so it is told apart by item id instead.
    show: () => shown(ALL),
    facets: (params) => shown(["items", "tree", "comments"], held(params, ["projects", "all", "root"])),
    changes: (params) => shown(ALL, held(params, ["projects", "item"])),
    // Any change, a comment too, takes an item out of the group of untouched finds.
    triage: (params) => shown(ALL, held(params)),
    week: (params) => shown(["items", "tree", "order", "settings"], held(params, ["projects"])),
    context: () => shown(["items", "tree", "log"]),
    // A session was last active when an item that names it changed last, and these changes move that time.
    sessions: (params) => shown(["items", "tree", "comments", "log", "pointers", "pairings"], held(params)),
    sprints: (params) => shown(["items", "tree", "log", "sprints"], held(params, ["projects"])),
    tags: () => shown(["items", "tags"]),
    projects: () => shown(["items"]),
    watching: () => shown(["watches"]),
    waits: () => shown(["items", "settings"]),
    reminderDraft: () => shown(["items"]),
    triggers: (params) => shown(["items", "watches", "settings"], held(params, ["item"])),
    integrations: () => shown(["items", "settings"]),
    routines: () => shown(["items", "settings"]),
    agents: () => shown(["items"]),
    outbox: () => shown(["items", "log", "comments"]),
    // The count of what waits to be sent grows with any change of a paired item, but for a new place in the order.
    connectorShow: (params) =>
        shown(["items", "tree", "comments", "log", "pointers", "pairings", "watches", "settings"], held(params)),
    outside: () => shown(["pairings"]),
    config: () => shown(["settings"]),
    // None of these reads the journal: machine facts and people, which their own writes refresh.
    openers: () => NOTHING,
    about: () => NOTHING,
    // What the accounts used stands outside the journal, and the page reads it again by its own clock.
    aiUsage: () => NOTHING,
    people: () => NOTHING,
    readers: () => NOTHING,
    connectorCheck: () => NOTHING,
    uiGet: () => NOTHING,
    myGet: () => NOTHING,
};

function isReadName(method: string): method is WorkReadName {
    return Object.hasOwn(SHOWN, method);
}

/** True when a change of these subjects can touch the answer of this read. A method with no row is always touched. */
export function showsAny(method: string, params: unknown, subjects: readonly WorkSubject[]): boolean {
    if (!isReadName(method)) {
        return true;
    }

    const read = SHOWN[method](typeof params === "object" && params !== null ? (params as Params) : {});

    return subjects.some((subject) => {
        const colon = subject.indexOf(":");
        const name = colon === -1 ? subject : subject.slice(0, colon);
        const project = colon === -1 ? undefined : subject.slice(colon + 1);
        const same = project === undefined || read.project === undefined || read.project === project;

        return same && (read.subjects as readonly string[]).includes(name);
    });
}

/** What a change touched. Absent items: any item. Absent subjects (an older server): anything. */
export interface Touched {
    items?: readonly string[];
    subjects?: readonly WorkSubject[];
}

function touches(query: Query, { items, subjects }: Touched): boolean {
    const [, method, params] = query.queryKey;

    if (subjects !== undefined && typeof method === "string" && !showsAny(method, params, subjects)) {
        return false;
    }

    // Only the detail of one item can be told apart by id: it stays fresh when its data names none of the changed ones.
    if (method !== "show" || items === undefined || query.state.data === undefined) {
        return true;
    }

    const text = SafeJSON.stringify(query.state.data);
    return items.some((item) => text.includes(item));
}

/** Marks stale every work query that a change can touch. */
export function invalidateWork(client: QueryClient, touched: Touched = {}): void {
    void client.invalidateQueries({ queryKey: [WORK_QUERY_ROOT], predicate: (query) => touches(query, touched) });
}

/** Marks stale what one write of this tab touched. With no reply the write says nothing, so everything is. */
export function invalidateWritten(client: QueryClient, reply?: Reply<unknown>): void {
    const touched = reply === undefined ? {} : touchedBy(reply);

    if (touched !== null) {
        invalidateWork(client, touched);
    }
}

function touchedByAll(replies: readonly Reply<unknown>[]): Touched | null {
    const subjects = new Set<WorkSubject>();
    let changed = false;

    for (const reply of replies) {
        const touched = touchedBy(reply);

        if (touched === null) {
            continue;
        }

        if (touched.subjects === undefined) {
            return {};
        }

        changed = true;

        for (const subject of touched.subjects) {
            subjects.add(subject);
        }
    }

    return changed ? { subjects: [...subjects] } : null;
}

/**
 * What the reply of a write of this tab touched, by its receipt: null when the store changed nothing. A reply with no
 * receipt, or one that does not name its subjects, says too little, so everything is touched. So does a write that
 * went through the old handoff log: that part writes after the receipt is made.
 */
export function touchedBy(reply: Reply<unknown>): Touched | null {
    // A batch has no receipt of its own: each of its calls has one. A batch that stopped says nothing.
    if (reply.ok && reply.verb === "batch" && Array.isArray(reply.data)) {
        return touchedByAll(reply.data as Reply<unknown>[]);
    }

    const receipt = reply.receipt;
    const data = reply.ok && typeof reply.data === "object" && reply.data !== null ? reply.data : undefined;

    if (receipt === undefined || (data !== undefined && "legacy" in data)) {
        return {};
    }

    if (receipt.changes.length === 0) {
        return null;
    }

    return receipt.subjects === undefined ? {} : { subjects: receipt.subjects as WorkSubject[] };
}
