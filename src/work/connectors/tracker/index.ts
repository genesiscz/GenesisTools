/**
 * The tracker connector: an outside task per item, reached through a door of the tracker (the calls `create`, `get`,
 * `list`, `update`, `delete` and `label_task`, for tasks and task links). The door is an MCP server of the registry or
 * the tracker's own HTTP API (`settings.transport`); the project and the workspace come from the connector's settings.
 * A parent becomes the outside task's parent; a link becomes a task link, and a link the item drops is deleted
 * outside when this connector made it.
 */
import { createHash } from "node:crypto";
import { SafeJSON } from "@genesiscz/utils/json";
import { parentsFirst } from "@genesiscz/utils/work/connectors/order";
import { judgeFacts } from "@genesiscz/utils/work/connectors/three-way";
import type {
    Connector,
    ConnectorWay,
    FactChangedOutside,
    PushIntent,
    PushResult,
    RemoteItem,
    SentFacts,
    SyncedFact,
    WaysContext,
} from "@genesiscz/utils/work/connectors/types";
import type { Item, ItemFields } from "@genesiscz/utils/work/model/item";
import { ITEM_TYPES, type ItemState, type ItemType, type LinkKind } from "@genesiscz/utils/work/model/vocab";
import { z } from "zod";
import type { DoorOptions, TrackerCall, TrackerTransport } from "./door";
import { mcpTransport } from "./mcp";
import { apiTransport } from "./vitrinka-api";

export { type PacingOptions, rateLimitPause } from "./door";
export { mcpDoor, pacedCall } from "./mcp";
export { apiDoor, VitrinkaApiClient } from "./vitrinka-api";

/** The ways to the tracker. A new way is one file and one row in WAYS. */
const TRANSPORT_KINDS = ["mcp", "api"] as const;
type TransportKind = (typeof TRANSPORT_KINDS)[number];

/** A section written before `transport` existed names the MCP server as a flat `server`: it reads as `mcp.server`. */
function withOldServer(raw: unknown): unknown {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        return raw;
    }

    const section = new Map<string, unknown>(Object.entries(raw));
    const server = section.get("server");
    section.delete("server");

    if (typeof server === "string" && !section.has("mcp")) {
        section.set("mcp", { server });
    }

    return Object.fromEntries(section);
}

export const trackerSettings = z.preprocess(
    withOldServer,
    z
        .object({
            /** The way to the tracker that is in use. Without it: `mcp` when it has settings, else `api`. */
            transport: z.enum(TRANSPORT_KINDS).optional(),
            /** The way through an MCP server of the registry. */
            mcp: mcpTransport.settings.optional(),
            /** The way through the tracker's own HTTP API. */
            api: apiTransport.settings.optional(),
            /** The project slug a new outside task goes into. */
            project: z.string().min(1),
            /** The workspace slug, when the server or the token does not bind one by itself. */
            workspace: z.string().optional(),
            /** The longest title the tracker takes; a longer one is cut there, and the full title opens the body. */
            titleLimit: z.number().int().positive().optional(),
            /** The outside type of each local type; a type left out takes the default of DEFAULT_TYPES. */
            types: z.partialRecord(z.enum(ITEM_TYPES), z.string().min(1)).optional(),
            /**
             * The label that keeps the local type on a task whose outside type is another (`{type}` is the local type), so
             * a pull gives the local type back. An empty string sends no label.
             */
            typeLabel: z.string().optional(),
        })
        .superRefine((settings, ctx) => {
            const kind = transportKindOf(settings);

            if (settings[kind] === undefined) {
                ctx.addIssue({ code: "custom", path: [kind], message: `the transport ${kind} has no settings` });
            }
        })
);

/** The way in use: the one `transport` names, else `mcp` when it has settings, else `api`. */
function transportKindOf(settings: { transport?: TransportKind; mcp?: unknown; api?: unknown }): TransportKind {
    return settings.transport ?? (settings.mcp !== undefined || settings.api === undefined ? "mcp" : "api");
}

/**
 * The ways as `connectorShow` lists them. Each way's own settings are read alone, so a section whose `transport`
 * names a way without settings still lists the other way as ready.
 */
function trackerWays(ctx: WaysContext<unknown>): ConnectorWay[] {
    const raw = withOldServer(ctx.settings);
    const section = raw !== null && typeof raw === "object" ? new Map<string, unknown>(Object.entries(raw)) : new Map();
    const mcp = mcpTransport.settings.safeParse(section.get("mcp"));
    const api = apiTransport.settings.safeParse(section.get("api"));
    const transport = z.enum(TRANSPORT_KINDS).safeParse(section.get("transport"));
    const inUse = transportKindOf({
        ...(transport.success ? { transport: transport.data } : {}),
        ...(mcp.success ? { mcp: mcp.data } : {}),
        ...(api.success ? { api: api.data } : {}),
    });
    const tokenSaved = api.success && ctx.saved(api.data.token.path);
    return [
        {
            id: "mcp",
            label: "MCP server",
            detail: mcp.success ? `the MCP server ${mcp.data.server}` : "no MCP server is named",
            ready: mcp.success && ctx.has.has("mcp"),
            inUse: inUse === "mcp",
            needs: ["mcp"],
        },
        {
            id: "api",
            label: "HTTP API",
            detail: !api.success
                ? "no API address is saved"
                : `${new URL(api.data.baseUrl).origin}, ${tokenSaved ? "token saved" : "no token saved"}`,
            ready: tokenSaved && ctx.has.has("vault"),
            inUse: inUse === "api",
            needs: ["vault"],
        },
    ];
}

/** The title limit of the tracker this connector was first written for. */
const DEFAULT_TITLE_LIMIT = 500;

export type TrackerSettings = z.infer<typeof trackerSettings>;

/** One way to the tracker with its own settings bound. */
interface Way {
    describe(): string;
    open<T>(options: DoorOptions, pass: (call: TrackerCall) => Promise<T>): Promise<T>;
}

function bound<S>(transport: TrackerTransport<S>, settings: S | undefined, kind: TransportKind): Way {
    if (settings === undefined) {
        throw new Error(`the tracker's settings give nothing for the transport ${kind}`);
    }

    return {
        describe: () => transport.describe(settings),
        open: (options, pass) => transport.open(settings, options, pass),
    };
}

const WAYS: Record<TransportKind, (settings: TrackerSettings) => Way> = {
    mcp: (settings) => bound(mcpTransport, settings.mcp, "mcp"),
    api: (settings) => bound(apiTransport, settings.api, "api"),
};

function wayOf(settings: TrackerSettings): Way {
    return WAYS[transportKindOf(settings)](settings);
}

/** The longest one call of a pass may take. */
const CALL_TIMEOUT_MS = 60_000;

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
 * ReservineFront pairings left with an empty remote key). So a create leaves the parent out; an update sends 0
 * (`updateArgs`).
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

/**
 * The arguments of the update call. A null parent means "no parent". The tracker's update reads a missing parent as
 * "leave it" and 0 as "remove it", and its MCP tool takes a number or a string there, never null. So a removed parent
 * goes as 0.
 */
export function updateArgs(
    settings: TrackerSettings,
    key: string,
    update: Record<string, unknown>
): Record<string, unknown> {
    const fields = update.parentId === null ? { ...update, parentId: 0 } : update;

    return scoped(settings, { kind: "task", id: key, ...fields });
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
    call: TrackerCall,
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

        const reply = await call(
            "create",
            scoped(settings, {
                kind: "task_link",
                id: taskId(key),
                toTaskId: taskId(relation.target),
                rel: relation.rel,
                ...(relation.label !== undefined ? { label: relation.label } : {}),
            }),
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
            await call("delete", scoped(settings, { kind: "task_link", id: taskId(id) }), "delete task_link");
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
    call: TrackerCall,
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
    const asked = new Set<string>();

    do {
        if (cursor !== undefined) {
            asked.add(cursor);
        }

        const args = { kind: "task", project, parent: task.id, lens: "all", limit: CHILDREN_PER_READ };
        const page = await call(
            "list",
            scoped(settings, cursor === undefined ? args : { ...args, cursor }),
            `list children of ${task.id}`
        );

        for (const key of rowKeysOf(page.tasks)) {
            keys.add(key);
        }

        cursor = typeof page.nextCursor === "string" && page.nextCursor !== "" ? page.nextCursor : undefined;

        if (cursor !== undefined && asked.has(cursor)) {
            throw new Error(`the tracker repeated a page cursor while listing the children of ${task.id}`);
        }
    } while (cursor !== undefined);

    return [...keys];
}

/**
 * Reads outside tasks by key, one `get` each. With `tree` each read also lists the task's children (every one,
 * whatever a content lens would fold), and the walk goes on with them level by level, so a parent always comes before
 * its children and each task is read once. One read per task, because a tree row carries no body.
 */
export async function readTasks(
    call: TrackerCall,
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
            const task = taskOf(await call("get", scoped(settings, args), `get ${key}`));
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

    // Asked keys that sit below one another arrive on one level, so the walk alone does not order them.
    return parentsFirst(remotes);
}

export const trackerConnector: Connector<unknown> = {
    id: "tracker",
    settings: trackerSettings,
    needs: [],
    can: { create: true, pull: true, labels: true, comments: false, parents: true, links: true },
    ways: trackerWays,

    stateMatches: (remote, local) => remote.status === STATUS_OF[local],

    async status(ctx) {
        const parsed = trackerSettings.safeParse(ctx.settings);

        if (!parsed.success) {
            return { ok: false, detail: `settings: ${parsed.error.issues[0]?.message ?? "invalid"}` };
        }

        return { ok: true, detail: `${wayOf(parsed.data).describe()}, project ${parsed.data.project}` };
    },

    async reach(ctx) {
        const parsed = trackerSettings.safeParse(ctx.settings);

        if (!parsed.success) {
            return { ok: false, detail: `settings: ${parsed.error.issues[0]?.message ?? "invalid"}` };
        }

        const settings = parsed.data;
        const way = wayOf(settings);

        try {
            await way.open(
                { timeoutMs: CALL_TIMEOUT_MS, pacing: { maxAttempts: 1 }, readOnly: true, project: ctx.project },
                (call) =>
                    call(
                        "list",
                        scoped(settings, { kind: "task", project: settings.project, lens: "all", limit: 1 }),
                        `list one task of ${settings.project}`
                    )
            );
            return { ok: true, detail: `${way.describe()} answers for the project ${settings.project}` };
        } catch (error) {
            return { ok: false, detail: error instanceof Error ? error.message : String(error) };
        }
    },

    async push(intents: readonly PushIntent[], ctx): Promise<PushResult[]> {
        const settings = trackerSettings.parse(ctx.settings);
        return wayOf(settings).open(
            {
                timeoutMs: CALL_TIMEOUT_MS,
                project: ctx.project,
                ...(ctx.keepAlive !== undefined ? { pacing: { keepAlive: ctx.keepAlive } } : {}),
            },
            async (call) => {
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
                            outside ??= await call(
                                "get",
                                scoped(settings, { kind: "task", id: taskId(key), include: ["links"] }),
                                "get"
                            );
                            return outside;
                        };

                        if (key === "") {
                            const patch = patchOf(intent, true, settings);
                            const made = await call("create", createArgs(settings, patch, labels), "create");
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
                                await call("update", updateArgs(settings, key, update), "update");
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
                            await call(
                                "label_task",
                                scoped(settings, {
                                    id: key,
                                    add: acceptedLabels,
                                    ...(typeAccepted && types.remove.length > 0 ? { remove: types.remove } : {}),
                                }),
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
            }
        );
    },

    async pull(ask, ctx): Promise<RemoteItem[]> {
        const settings = trackerSettings.parse(ctx.settings);
        return wayOf(settings).open({ timeoutMs: CALL_TIMEOUT_MS, project: ctx.project }, (call) =>
            readTasks(call, settings, ask)
        );
    },
};
