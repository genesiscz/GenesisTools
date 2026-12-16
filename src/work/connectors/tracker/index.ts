/**
 * The tracker connector: an outside task per item, reached through the tracker's MCP server (the generic doors
 * `create`, `get`, `list`, `update`, `delete` and `label_task`, for tasks and task links). The server name, the project and the
 * workspace come from the connector's settings, so no tracker is named in code. A parent becomes the outside task's
 * parent; a link becomes a task link, and a link the item drops is deleted outside when this connector made it.
 */
// lint-rules-ignore: the MCP kit lives in the scripts tool; a connector is tool code that calls an MCP server
import { createHash } from "node:crypto";
import { data, isError, type Kit, text, withKit } from "@app/scripts/lib/kit";
import { retry } from "@genesiscz/utils/async";
import { SafeJSON } from "@genesiscz/utils/json";
import { judgeFacts } from "@genesiscz/utils/work/connectors/three-way";
import type {
    Connector,
    FactChangedOutside,
    PushIntent,
    PushResult,
    RemoteItem,
    SentFacts,
    SyncedFact,
} from "@genesiscz/utils/work/connectors/types";
import type { Item, ItemFields } from "@genesiscz/utils/work/model/item";
import { ITEM_TYPES, type ItemState, type ItemType, type LinkKind } from "@genesiscz/utils/work/model/vocab";
import { z } from "zod";

export const trackerSettings = z.object({
    /** The MCP server's name in the registry. */
    server: z.string().min(1),
    /** The project slug a new outside task goes into. */
    project: z.string().min(1),
    /** The workspace slug, when the server does not bind one by itself. */
    workspace: z.string().optional(),
    /** The longest title the tracker takes; a longer one is cut there, and the full title opens the body. */
    titleLimit: z.number().int().positive().optional(),
    /** The outside type of each local type; a type left out takes the default of DEFAULT_TYPES. */
    types: z.partialRecord(z.enum(ITEM_TYPES), z.string().min(1)).optional(),
    /**
     * The label that keeps the local type on a task whose outside type is another (`{type}` is the local type), so a
     * pull gives the local type back. An empty string sends no label.
     */
    typeLabel: z.string().optional(),
});

/** The title limit of the tracker this connector was first written for. */
const DEFAULT_TITLE_LIMIT = 500;

export type TrackerSettings = z.infer<typeof trackerSettings>;

const STATUS_OF: Record<ItemState, string> = {
    spotted: "backlog",
    open: "todo",
    active: "in_progress",
    // An item that waits for the owner's confirm is in review outside; a pull of in_review matches it again.
    fixed: "in_review",
    done: "done",
    dropped: "cancelled",
    reopened: "todo",
};

const STATE_OF: Record<string, ItemState> = {
    // A spotted item goes out as backlog (STATUS_OF), so a backlog task reads back as spotted and a pull keeps it.
    backlog: "spotted",
    todo: "open",
    in_progress: "active",
    in_review: "active",
    done: "done",
    cancelled: "dropped",
};

/** The outside type of each local type in the tracker this connector was first written for. */
const DEFAULT_TYPES: Record<ItemType, string> = {
    epic: "epic",
    handoff: "task",
    feature: "story",
    bug: "bug",
    incident: "bug",
    task: "task",
    test: "qa",
    cleanup: "task",
    check: "qa",
    idea: "task",
    risk: "watch",
    limit: "task",
    todo: "todo",
};

const DEFAULT_TYPE_LABEL = "type:{type}";

export function outsideType(type: ItemType, settings: TrackerSettings): string {
    return settings.types?.[type] ?? DEFAULT_TYPES[type];
}

function typeLabelOf(type: ItemType, settings: TrackerSettings): string | undefined {
    const template = settings.typeLabel ?? DEFAULT_TYPE_LABEL;
    return template === "" ? undefined : template.replaceAll("{type}", type);
}

/** The type labels a push adds and removes: the local type's label when the outside type differs, no other. */
export function typeLabels(type: ItemType, settings: TrackerSettings): { add: string[]; remove: string[] } {
    const wanted = outsideType(type, settings) !== type ? typeLabelOf(type, settings) : undefined;
    const remove = ITEM_TYPES.map((other) => typeLabelOf(other, settings)).filter(
        (label): label is string => label !== undefined && label !== wanted
    );
    return { add: wanted !== undefined ? [wanted] : [], remove };
}

/**
 * The local type of an outside task: the type label when it still fits the outside type, else the one local type
 * that maps to it (the type of the same name first). An outside type no local type maps to gives nothing.
 */
export function localTypeOf(
    remote: unknown,
    labels: readonly string[],
    settings: TrackerSettings
): ItemType | undefined {
    if (typeof remote !== "string") {
        return undefined;
    }

    const labelled = ITEM_TYPES.find(
        (type) => labels.includes(typeLabelOf(type, settings) ?? "") && outsideType(type, settings) === remote
    );

    if (labelled !== undefined) {
        return labelled;
    }

    const candidates = ITEM_TYPES.filter((type) => outsideType(type, settings) === remote);
    const same = candidates.find((type) => type === remote);
    return same ?? (candidates.length === 1 ? candidates[0] : undefined);
}

/** The fields a body is made of, in the order a reader wants them. */
const BODY_FIELDS: readonly { field: keyof ItemFields; label: string }[] = [
    { field: "where", label: "Where" },
    { field: "why", label: "Why" },
    { field: "userSees", label: "What a user sees" },
    { field: "cost", label: "Cost" },
    { field: "measured", label: "Measured" },
];

const RENDER_MARK = /\n*<!-- tools work: from the item's fields, ([0-9a-f]{12}) -->\s*$/;

function hashOf(textToHash: string): string {
    return createHash("sha256").update(textToHash.trim()).digest("hex").slice(0, 12);
}

/** The body of an item that has none: its fields, one paragraph each. Nothing when no field is filled. */
function fieldsText(item: Item): string | undefined {
    const paragraphs = BODY_FIELDS.flatMap(({ field, label }) => {
        const value = item.fields[field];
        return typeof value === "string" && value.trim() !== "" ? [`**${label}:** ${value.trim()}`] : [];
    });
    return paragraphs.length > 0 ? paragraphs.join("\n\n") : undefined;
}

/** A body made from the fields, closed by a mark with the hash of the text, so a later push knows it is untouched. */
function markRender(body: string): string {
    return `${body}\n\n<!-- tools work: from the item's fields, ${hashOf(body)} -->`; // check-tool-commands-ignore: a mark RENDER_MARK reads back, not a hint
}

/** True for a body this connector rendered from the fields and nobody has edited since. */
export function isUntouchedRender(body: string): boolean {
    const mark = RENDER_MARK.exec(body);
    return mark !== null && hashOf(body.slice(0, mark.index)) === mark[1];
}

/** The answer of a door: its JSON, or an error with the server's own text. */
function answer(raw: unknown, what: string): Record<string, unknown> {
    if (isError(raw)) {
        throw new Error(`${what}: ${text(raw).slice(0, 300)}`);
    }

    const parsed = data<Record<string, unknown>>(raw);

    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`${what}: no JSON in the answer (${text(raw).slice(0, 200)})`);
    }

    return parsed;
}

function idOf(reply: Record<string, unknown>): string | null {
    const task = reply.task;
    const id = reply.id ?? (task !== null && typeof task === "object" && "id" in task ? task.id : undefined);
    return typeof id === "number" || (typeof id === "string" && id.trim() !== "") ? String(id) : null;
}

function scoped(settings: TrackerSettings, args: Record<string, unknown>): Record<string, unknown> {
    return settings.workspace !== undefined ? { ...args, workspace: settings.workspace } : args;
}

/** The task of a door's answer: under `task`, or the answer itself. */
function taskOf(reply: Record<string, unknown>): Record<string, unknown> {
    const task = reply.task;
    return task !== null && typeof task === "object" && !Array.isArray(task)
        ? (task as Record<string, unknown>)
        : reply;
}

const RATE_LIMITED = /rate_limited|rate limit exceeded|too many requests/i;
const RETRY_AFTER = /retry[-_ ]?after\D{0,4}(\d+(?:\.\d+)?)/i;

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** The pause before the next try of a rate-limited call: the server's Retry-After when it names one, else double. */
export function rateLimitPause(message: string, previousMs: number, limits: { baseMs: number; maxMs: number }): number {
    const named = RETRY_AFTER.exec(message);

    if (named !== null) {
        return Math.ceil(Number(named[1]) * 1000);
    }

    return Math.min(Math.max(previousMs * 2, limits.baseMs), limits.maxMs);
}

export interface PacingOptions {
    /** False when the caller lost its lease: stop waiting and fail the call. */
    keepAlive?: () => boolean;
    baseMs?: number;
    maxMs?: number;
    maxAttempts?: number;
    deadlineMs?: number;
}

/**
 * A door call that waits out a rate limit and paces the calls after it: each try after a refusal waits the
 * server's Retry-After (else a doubling pause from `baseMs` to `maxMs`), the next calls start with that pause, and
 * each call that passes halves it. A thrown transport error and an `isError` answer count alike; any other error
 * goes back at once.
 */
export function pacedCall(
    call: Kit["call"],
    { keepAlive, baseMs = 1000, maxMs = 30_000, maxAttempts = 8, deadlineMs = 55_000 }: PacingOptions = {}
): Kit["call"] {
    let pause = 0;
    return async (server, tool, args) => {
        const deadline = Date.now() + deadlineMs;
        if (pause > 0) {
            if (Date.now() + pause >= deadline) {
                throw new Error("rate_limited: Retry-After exceeds this operation deadline; retry later");
            }
            await Bun.sleep(pause);
        }

        const result = await retry(
            async () => {
                // Checked right before the call, not once per item: a pacing delay or a slow call before it may have
                // outlasted the lease, and the final SQLite fence cannot undo a remote write.
                if (keepAlive?.() === false) {
                    throw new Error("the sync lease was lost; the next pass pushes it");
                }

                const raw = await call(server, tool, args);

                if (isError(raw) && RATE_LIMITED.test(text(raw))) {
                    throw new Error(text(raw));
                }

                return raw;
            },
            {
                maxAttempts,
                shouldRetry: (error) => {
                    if (!RATE_LIMITED.test(messageOf(error)) || keepAlive?.() === false) {
                        return false;
                    }
                    pause = rateLimitPause(messageOf(error), pause, { baseMs, maxMs });
                    return Date.now() + pause < deadline;
                },
                getDelay: () => pause,
            }
        );
        pause = pause >= 2 * baseMs ? Math.floor(pause / 2) : 0;
        return result;
    };
}

/** The patch key of each fact a push writes. */
const PATCH_KEY_OF: Partial<Record<SyncedFact, string>> = {
    state: "status",
    title: "title",
    body: "body",
    type: "type",
    parent: "parentId",
};

/** The facts a patch writes, in the words it writes them. */
export function factsOfPatch(patch: Record<string, unknown>): SentFacts {
    const facts: SentFacts = {};

    for (const [fact, key] of Object.entries(PATCH_KEY_OF) as [SyncedFact, string][]) {
        const value = patch[key];

        if (typeof value === "string" || typeof value === "number" || value === null) {
            facts[fact] = value === null ? "" : String(value);
        }
    }

    return facts;
}

/**
 * The same facts as the task holds them. With no base for the body, an untouched render of the fields counts as empty,
 * so the newer render replaces it, but only when `ownRender` says the render is this item's own: a pairing that pushed
 * before the base was kept. A new pair holds no base either, and the render on its task is another item's text (a
 * reconciliation on 2026-12-16 overwrote one that way).
 */
export function outsideFacts(
    task: Record<string, unknown>,
    { base, ours, ownRender }: { base: SentFacts; ours: SentFacts; ownRender: boolean }
): SentFacts {
    const text = (value: unknown): string | undefined =>
        typeof value === "string" || typeof value === "number" ? String(value) : undefined;
    const body = text(task.body) ?? "";
    const facts: SentFacts = {
        state: text(task.status),
        title: text(task.title),
        body: ownRender && base.body === undefined && body !== ours.body && isUntouchedRender(body) ? "" : body,
        type: text(task.type),
        parent: text(task.parentId) ?? "",
    };
    return Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined));
}

function typeFact(native: string, label: string): string {
    return SafeJSON.stringify([native, label]);
}

export function trackerFacts(
    task: Record<string, unknown>,
    input: { base: SentFacts; ours: SentFacts; settings: TrackerSettings; ownRender: boolean }
): SentFacts {
    const result = outsideFacts(task, input);
    if (result.type !== undefined) {
        const labels = Array.isArray(task.labels)
            ? task.labels.flatMap((label: unknown) => {
                  if (typeof label === "string") {
                      return [label];
                  }
                  return label !== null &&
                      typeof label === "object" &&
                      "name" in label &&
                      typeof label.name === "string"
                      ? [label.name]
                      : [];
              })
            : [];
        const type = localTypeOf(task.type, labels, input.settings);
        const label = type === undefined ? "" : (typeLabels(type, input.settings).add[0] ?? "");
        result.type = typeFact(result.type, label);
    }
    return result;
}

/** The patch with only the facts to write (its other keys, such as labels, stay). */
function withOnly(patch: Record<string, unknown>, send: readonly SyncedFact[]): Record<string, unknown> {
    const dropped = new Set(
        (Object.entries(PATCH_KEY_OF) as [SyncedFact, string][])
            .filter(([fact]) => !send.includes(fact))
            .map(([, key]) => key)
    );
    return Object.fromEntries(Object.entries(patch).filter(([key]) => !dropped.has(key)));
}

/**
 * A numeric key is sent as a number, as the task doors expect; any other key as it is. A key a number cannot hold
 * exactly (beyond the safe integers, or with leading zeros) stays the string it is, so it names the paired task.
 */
function taskId(key: string): number | string {
    const id = Number(key);
    return /^\d+$/.test(key) && Number.isSafeInteger(id) && String(id) === key ? id : key;
}

/**
 * The title as the tracker takes it, and the body: the item's own, or its fields when it has none (marked as a
 * render). A title over the limit is cut, and the full title opens the body.
 */
function titleAndBody(item: Item, limit: number): { title: string; body?: string } {
    const chars = Array.from(item.title);
    const own = item.body !== null && item.body !== undefined && item.body !== "" ? item.body : undefined;
    const rendered = own === undefined ? fieldsText(item) : undefined;
    const cut = chars.length > limit;
    const title = cut ? `${chars.slice(0, limit - 1).join("")}…` : item.title;
    const text = own ?? rendered;
    const full = cut ? (text !== undefined ? `${item.title}\n\n${text}` : item.title) : text;

    if (full === undefined) {
        return item.body === "" ? { title, body: "" } : { title };
    }

    return { title, body: rendered !== undefined ? markRender(full) : full };
}

/** What a push sends: the facts the local side owns. A task born outside keeps its own title, text and parent. */
export function patchOf(intent: PushIntent, bornHere: boolean, settings: TrackerSettings): Record<string, unknown> {
    const { item } = intent;
    const patch: Record<string, unknown> = { status: STATUS_OF[item.state] };

    if (bornHere) {
        Object.assign(patch, titleAndBody(item, settings.titleLimit ?? DEFAULT_TITLE_LIMIT));
        if (patch.body === undefined && intent.pairing?.sent?.body !== undefined) {
            patch.body = "";
        }
        patch.type = outsideType(item.type, settings);

        if (intent.parentKey !== undefined) {
            patch.parentId = intent.parentKey === null ? null : taskId(intent.parentKey);
        }
    }

    return patch;
}

/**
 * The arguments of the create call for a new task. A null parent means "no parent", and Vitrinka's create_task takes
 * a number or a string at /parentId, never null: a root item's create was refused (2026-12-16, 17 ReservineBack and
 * ReservineFront pairings left with an empty remote key). So a create leaves the parent out; an update still sends
 * null, which clears a parent.
 */
export function createArgs(
    settings: TrackerSettings,
    patch: Record<string, unknown>,
    labels: readonly string[]
): Record<string, unknown> {
    const { parentId, ...rest } = patch;
    const fields = parentId === null || parentId === undefined ? rest : { ...rest, parentId };

    return scoped(settings, { kind: "task", project: settings.project, ...fields, labels: [...labels] });
}

/** The task link relation of each local link kind; the kinds the tracker has no name for go as a custom label. */
const RELATION_OF: Record<LinkKind, { rel: string; label?: string }> = {
    related: { rel: "relates" },
    blocks: { rel: "blocks" },
    "duplicate-of": { rel: "duplicates" },
    "recheck-of": { rel: "custom", label: "recheck of" },
    "follow-up-of": { rel: "custom", label: "follow-up of" },
};

interface OutsideLink {
    id?: number | string;
    rel: string;
    label?: string;
    direction?: string;
    target: string;
}

/** The task's links; undefined when the answer carries no link list, which proves nothing about the links. */
export function linksOf(reply: Record<string, unknown>): OutsideLink[] | undefined {
    const task =
        reply.task !== null && typeof reply.task === "object" ? (reply.task as Record<string, unknown>) : reply;
    const raw = Array.isArray(task.links) ? task.links : Array.isArray(reply.links) ? reply.links : undefined;

    if (raw === undefined) {
        return undefined;
    }

    return raw.flatMap((link: unknown) => {
        if (link === null || typeof link !== "object") {
            return [];
        }

        const row = link as Record<string, unknown>;
        const to = row.task !== null && typeof row.task === "object" && "id" in row.task ? row.task.id : row.toTaskId;

        if (typeof row.rel !== "string" || (typeof to !== "number" && typeof to !== "string")) {
            return [];
        }

        return [
            {
                rel: row.rel,
                target: String(to),
                ...(typeof row.id === "number" || typeof row.id === "string" ? { id: row.id } : {}),
                ...(typeof row.label === "string" ? { label: row.label } : {}),
                ...(typeof row.direction === "string" ? { direction: row.direction } : {}),
            },
        ];
    });
}

/** "relates" holds both ways; every other relation is read from the side that made it. */
export function hasLink(
    existing: readonly OutsideLink[],
    wanted: { rel: string; label?: string; target: string }
): boolean {
    return existing.some(
        (link) =>
            link.rel === wanted.rel &&
            link.target === wanted.target &&
            (wanted.rel === "relates" || link.direction === undefined || link.direction === "out") &&
            (wanted.label === undefined || link.label === wanted.label)
    );
}

/** The connector's own name of a link it made: the relation, its label and the target task. */
export function linkKeyOf(link: { rel: string; label?: string; target: string }): string {
    return `${link.rel}|${link.label ?? ""}|${link.target}`;
}

/**
 * Makes the task's links follow the item's: it creates each link the item has and the task lacks, and deletes each
 * link this connector made that the item no longer has. A link made by hand outside is never deleted. `made` maps
 * the key of each link this connector made to the id the tracker answered; it changes in place, so a failure part way
 * keeps what was done. A delete names that exact id: a link made again by hand under the same relation has another
 * one and stays. While `complete` is false a link target has no outside key yet, so nothing is deleted.
 */
export async function syncLinks(
    call: Kit["call"],
    settings: TrackerSettings,
    input: {
        key: string;
        links: readonly { kind: LinkKind; remoteKey: string }[];
        made: Map<string, string>;
        existing: OutsideLink[];
        complete: boolean;
    }
): Promise<void> {
    const { key, made, existing } = input;
    const wanted = new Map<string, { rel: string; label?: string; target: string }>();

    for (const link of input.links) {
        if (link.remoteKey !== key) {
            const relation = { ...RELATION_OF[link.kind], target: link.remoteKey };
            wanted.set(linkKeyOf(relation), relation);
        }
    }

    for (const [linkKey, relation] of wanted) {
        if (hasLink(existing, relation)) {
            continue;
        }

        const reply = answer(
            await call(
                settings.server,
                "create",
                scoped(settings, {
                    kind: "task_link",
                    id: taskId(key),
                    toTaskId: taskId(relation.target),
                    rel: relation.rel,
                    ...(relation.label !== undefined ? { label: relation.label } : {}),
                })
            ),
            "create task_link"
        );
        const id = idOf(reply);
        existing.push({ ...relation, direction: "out", ...(id !== null ? { id } : {}) });

        // A link with no answered id cannot be told from one made by hand later, so it is never this connector's.
        if (id !== null) {
            made.set(linkKey, id);
        }
    }

    if (!input.complete) {
        return;
    }

    for (const [linkKey, id] of [...made]) {
        if (wanted.has(linkKey)) {
            continue;
        }

        const outside = existing.find(
            (link) => link.direction !== "in" && link.id !== undefined && String(link.id) === id
        );

        if (outside !== undefined) {
            answer(
                await call(settings.server, "delete", scoped(settings, { kind: "task_link", id: taskId(id) })),
                "delete task_link"
            );
        }

        made.delete(linkKey);
    }
}

/** The labels of a task as the door answers them: plain names, or objects with a name. */
function labelsOf(task: Record<string, unknown>): string[] | undefined {
    if (!Array.isArray(task.labels)) {
        return undefined;
    }

    return task.labels.flatMap((label: unknown) => {
        if (typeof label === "string") {
            return [label];
        }

        if (typeof label === "object" && label !== null && "name" in label && typeof label.name === "string") {
            return [label.name];
        }

        return [];
    });
}

/**
 * One outside task as a pull reads it. A numeric id is its key: the spelling a child's `parentId` and a push use. The
 * door leaves `parentId` out for a task with no parent.
 */
export function remoteOf(task: Record<string, unknown>, asked: string, settings: TrackerSettings): RemoteItem {
    const status = typeof task.status === "string" ? task.status : undefined;
    const labels = labelsOf(task);
    const type = localTypeOf(task.type, labels ?? [], settings);
    const parent = task.parentId;
    return {
        remoteKey: typeof task.id === "number" ? String(task.id) : asked,
        ...(typeof task.title === "string" ? { title: task.title } : {}),
        // An untouched render of the fields is the item's own body as this side sent it, not a change.
        ...(typeof task.body === "string" && !isUntouchedRender(task.body) ? { body: task.body } : {}),
        ...(type !== undefined ? { type } : {}),
        ...(status !== undefined && Object.hasOwn(STATE_OF, status) ? { state: STATE_OF[status] } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(labels !== undefined ? { labels } : {}),
        parentKey: typeof parent === "number" && parent > 0 ? String(parent) : null,
    };
}

/** The most children one read with `include: ["children"]` lists; the door cuts the rest without a flag. */
const CHILDREN_PER_READ = 200;

/** The keys of task rows (`children` of a read, `tasks` of a list page). */
function rowKeysOf(rows: unknown): string[] {
    return (Array.isArray(rows) ? rows : []).flatMap((row) =>
        typeof row === "object" && row !== null && "id" in row && typeof row.id === "number" ? [String(row.id)] : []
    );
}

/**
 * The keys of a task's direct children. A read lists at most `CHILDREN_PER_READ`, so a full list may be cut: then the
 * list door with a parent filter pages every child, cursor by cursor.
 */
async function childKeysOf(
    call: Kit["call"],
    settings: TrackerSettings,
    task: Record<string, unknown>
): Promise<string[]> {
    const listed = rowKeysOf(task.children);

    if (listed.length < CHILDREN_PER_READ || typeof task.id !== "number") {
        return listed;
    }

    const keys = new Set(listed);
    const project = typeof task.project === "string" && task.project !== "" ? task.project : settings.project;
    let cursor: string | undefined;

    do {
        const args = { kind: "task", project, parent: task.id, lens: "all", limit: CHILDREN_PER_READ };
        const page = answer(
            await call(settings.server, "list", scoped(settings, cursor === undefined ? args : { ...args, cursor })),
            `list children of ${task.id}`
        );

        for (const key of rowKeysOf(page.tasks)) {
            keys.add(key);
        }

        cursor = typeof page.nextCursor === "string" && page.nextCursor !== "" ? page.nextCursor : undefined;
    } while (cursor !== undefined);

    return [...keys];
}

/**
 * Reads outside tasks by key, one `get` each. With `tree` each read also lists the task's children (every one,
 * whatever a content lens would fold), and the walk goes on with them level by level, so a parent always comes before
 * its children and each task is read once. One read per task, because a tree row carries no body.
 */
export async function readTasks(
    call: Kit["call"],
    settings: TrackerSettings,
    ask: { remoteKeys: readonly string[]; tree?: boolean }
): Promise<RemoteItem[]> {
    const remotes: RemoteItem[] = [];
    // The keys asked for or read so far, in both spellings: as asked and as the task's id.
    const seen = new Set<string>();
    let level: string[] = [...ask.remoteKeys];

    while (level.length > 0) {
        const below: string[] = [];

        for (const key of level) {
            if (seen.has(key)) {
                continue;
            }

            seen.add(key);
            const args = ask.tree
                ? { kind: "task", id: key, include: ["children"], lens: "all" }
                : { kind: "task", id: key };
            const task = taskOf(answer(await call(settings.server, "get", scoped(settings, args)), `get ${key}`));
            const remote = remoteOf(task, key, settings);

            if (remote.remoteKey !== key && seen.has(remote.remoteKey)) {
                continue;
            }

            seen.add(remote.remoteKey);
            remotes.push(remote);

            if (ask.tree) {
                below.push(...(await childKeysOf(call, settings, task)).filter((child) => !seen.has(child)));
            }
        }

        level = below;
    }

    return remotes;
}

export const trackerConnector: Connector<unknown> = {
    id: "tracker",
    settings: trackerSettings,
    can: { create: true, pull: true, labels: true, comments: false, parents: true, links: true },

    stateMatches: (remote, local) => remote.status === STATUS_OF[local],

    async status(ctx) {
        const parsed = trackerSettings.safeParse(ctx.settings);

        if (!parsed.success) {
            return { ok: false, detail: `settings: ${parsed.error.issues[0]?.message ?? "invalid"}` };
        }

        return { ok: true, detail: `server ${parsed.data.server}, project ${parsed.data.project}` };
    },

    async push(intents: readonly PushIntent[], ctx): Promise<PushResult[]> {
        const settings = trackerSettings.parse(ctx.settings);
        return withKit(
            async (kit) => {
                const call = pacedCall(
                    kit.call.bind(kit),
                    ctx.keepAlive !== undefined ? { keepAlive: ctx.keepAlive } : {}
                );
                const results: PushResult[] = [];

                for (const intent of intents) {
                    let key = intent.pairing?.remoteKey ?? "";
                    let sent: SentFacts = {};
                    let typeAccepted = false;
                    let changedOutside: FactChangedOutside[] = [];
                    // The links this connector made on an item born here; the remote-born item's links stay outside.
                    const ownsLinks =
                        intent.links !== undefined && (intent.pairing === null || intent.pairing.born === "local");
                    const made = new Map((intent.pairing?.madeLinks ?? []).map((link) => [link.key, link.id]));
                    const madeLinks = () => [...made].map(([linkKey, id]) => ({ key: linkKey, id }));

                    // A long wave renews the sync's lease as it goes; without it the pass would drop every answer.
                    if (ctx.keepAlive?.() === false) {
                        results.push({ ok: false, error: "the sync lease was lost; the next pass pushes it" });
                        continue;
                    }

                    try {
                        const bornHere = intent.pairing === null || intent.pairing.born === "local";
                        const types = bornHere ? typeLabels(intent.item.type, settings) : { add: [], remove: [] };
                        const labels = [...intent.labels, ...types.add];
                        let outside: Record<string, unknown> | undefined;
                        const outsideTask = async (): Promise<Record<string, unknown>> => {
                            outside ??= answer(
                                await call(
                                    settings.server,
                                    "get",
                                    scoped(settings, { kind: "task", id: taskId(key), include: ["links"] })
                                ),
                                "get"
                            );
                            return outside;
                        };

                        if (key === "") {
                            const patch = patchOf(intent, true, settings);
                            const made = answer(
                                await call(settings.server, "create", createArgs(settings, patch, labels)),
                                "create"
                            );
                            const id = idOf(made);

                            if (id === null) {
                                throw new Error("create: the answer carries no task id");
                            }

                            key = id;
                            sent = factsOfPatch(patch);
                            typeAccepted = true;
                        } else {
                            // Read the task first: a fact edited outside since the last push is never overwritten.
                            const patch = patchOf(intent, bornHere, settings);
                            const base = { ...intent.pairing?.sent };
                            // Only a pairing that pushed before the base was kept owns the render on the task.
                            const ownRender =
                                intent.pairing !== null &&
                                intent.pairing.sent === undefined &&
                                intent.pairing.state !== "pending";
                            const ours = factsOfPatch(patch);
                            const desiredType = ours.type;
                            const desiredLabel = types.add[0] ?? "";
                            if (desiredType !== undefined) {
                                ours.type = typeFact(desiredType, desiredLabel);
                                if (base.type !== undefined && !base.type.startsWith("[")) {
                                    base.type = typeFact(base.type, desiredLabel);
                                }
                            }
                            const judged = judgeFacts({
                                ours,
                                theirs: trackerFacts(taskOf(await outsideTask()), { base, ours, settings, ownRender }),
                                base,
                                ...(intent.force !== undefined ? { force: intent.force } : {}),
                            });
                            const update = withOnly(patch, judged.send);
                            changedOutside = judged.changedOutside;
                            typeAccepted = !changedOutside.some((entry) => entry.fact === "type");

                            if (Object.keys(update).length > 0) {
                                answer(
                                    await call(
                                        settings.server,
                                        "update",
                                        scoped(settings, { kind: "task", id: key, ...update })
                                    ),
                                    "update"
                                );
                            }
                            sent = judged.sent;
                            if (judged.send.includes("type") && desiredType !== undefined) {
                                const prior = trackerFacts(taskOf(await outsideTask()), {
                                    base,
                                    ours,
                                    settings,
                                    ownRender,
                                }).type;
                                const decoded: unknown = prior ? SafeJSON.parse(prior) : undefined;
                                const priorLabel = Array.isArray(decoded) ? decoded[1] : "";
                                sent.type = typeFact(desiredType, typeof priorLabel === "string" ? priorLabel : "");
                            }
                        }

                        const acceptedLabels = typeAccepted ? labels : intent.labels;
                        if (acceptedLabels.length > 0 || (typeAccepted && types.remove.length > 0)) {
                            answer(
                                await call(
                                    settings.server,
                                    "label_task",
                                    scoped(settings, {
                                        id: key,
                                        add: acceptedLabels,
                                        ...(typeAccepted && types.remove.length > 0 ? { remove: types.remove } : {}),
                                    })
                                ),
                                "label_task"
                            );
                            if (typeAccepted && sent.type !== undefined) {
                                sent.type = typeFact(outsideType(intent.item.type, settings), types.add[0] ?? "");
                            }
                        }

                        if (ownsLinks && intent.links !== undefined && (intent.links.length > 0 || made.size > 0)) {
                            const existing = linksOf(await outsideTask());

                            // Without the task's link list nothing can be judged: a retry keeps every link and its owner.
                            if (existing === undefined) {
                                throw new Error(`the tracker answered task ${key} without its links`);
                            }

                            await syncLinks(call, settings, {
                                key,
                                links: intent.links,
                                made,
                                existing,
                                complete: intent.linksComplete !== false,
                            });
                        }

                        results.push({
                            ok: true,
                            remoteKey: key,
                            sent,
                            ...(changedOutside.length > 0 ? { changedOutside } : {}),
                            ...(ownsLinks ? { madeLinks: madeLinks() } : {}),
                        });
                    } catch (error) {
                        results.push({
                            ok: false,
                            error: error instanceof Error ? error.message : String(error),
                            ...(key !== "" ? { remoteKey: key } : {}),
                            sent,
                            changedOutside,
                            ...(ownsLinks ? { madeLinks: madeLinks() } : {}),
                        });
                    }
                }

                return results;
            },
            { servers: [settings.server], timeoutMs: 60_000 }
        );
    },

    async pull(ask, ctx): Promise<RemoteItem[]> {
        const settings = trackerSettings.parse(ctx.settings);
        return withKit((kit) => readTasks(pacedCall(kit.call.bind(kit)), settings, ask), {
            servers: [settings.server],
            timeoutMs: 60_000,
        });
    },
};
