/**
 * The way to the tracker through its own HTTP API (Vitrinka's `/api/v1`). Each call of the connector is one request,
 * and its JSON answer has the shape the MCP tool gives, because the tracker's MCP server serves the same handlers.
 * The token is a pointer into the vault, so no config file holds it.
 */
import { ApiClient, ApiClientError } from "@genesiscz/utils/api/ApiClient";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SafeJSON } from "@genesiscz/utils/json";
import { isLoopbackUrl } from "@genesiscz/utils/notifications/channels/webhook";
import { isSecureRef, resolveSecret, type SecureRef } from "@genesiscz/utils/security";
import { withVaultPurpose } from "@genesiscz/utils/security/vault-purpose";
import { z } from "zod";
import { type PacingOptions, paced, type TrackerCall, type TrackerTool, type TrackerTransport } from "./door";

export const apiSettings = z.object({
    /** The tracker's address, for example https://tracker.example. */
    baseUrl: z.url().refine(carriesTokenSafely, { message: "baseUrl must be https, or http to this machine only" }),
    /** The token, as a pointer into the vault: a config never holds the token itself. */
    token: z.custom<SecureRef>(isSecureRef, { message: "token must be a vault reference" }),
});

export type ApiSettings = z.infer<typeof apiSettings>;

type Args = Record<string, unknown>;
type Answer = Record<string, unknown>;

/** The workspace of a request: a token of one person names it in a header, a token of one workspace needs none. */
interface Scope {
    workspace?: string;
}

const WORKSPACE_HEADER = "X-Vitrinka-Workspace";
const USER_AGENT = "genesis-tools-work";
const VAULT_PURPOSE = "call the tracker's HTTP API for a work sync; its token is kept in the vault";

/** True when a bearer token may go to this address: over https, or over plain http to this machine only. */
export function carriesTokenSafely(baseUrl: string): boolean {
    return URL.canParse(baseUrl) && (new URL(baseUrl).protocol === "https:" || isLoopbackUrl(baseUrl));
}

function scopeHeaders({ workspace }: Scope): Record<string, string> {
    return workspace !== undefined ? { [WORKSPACE_HEADER]: workspace } : {};
}

/** The tasks, task links and labels of Vitrinka's HTTP API that the tracker connector reads and writes. */
export class VitrinkaApiClient extends ApiClient {
    constructor({ baseUrl, token, timeoutMs }: { baseUrl: string; token: string; timeoutMs?: number }) {
        // Checked here, not only where the address is saved: every caller attaches the token through this client.
        if (!carriesTokenSafely(baseUrl)) {
            throw new Error(`the tracker's API token goes only over https or to this machine, not to ${baseUrl}`);
        }

        super({
            baseUrl,
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            userAgent: USER_AGENT,
            headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
            loggerContext: { component: "work:tracker-api" },
        });
    }

    /** One task; `include` adds its children (200 at most) or its links. */
    task(id: number, query: { include?: readonly string[]; lens?: string }, scope: Scope): Promise<unknown> {
        return this.get(`/api/v1/tasks/${id}`, {
            params: { include: query.include?.join(","), lens: query.lens },
            headers: scopeHeaders(scope),
        });
    }

    /** One page of a project's tasks as short rows; `nextCursor` of the answer names the next page. */
    tasks(
        project: string,
        query: { parent?: number; lens?: string; limit?: number; cursor?: string },
        scope: Scope
    ): Promise<unknown> {
        return this.get(`/api/v1/projects/${encodeURIComponent(project)}/tasks`, {
            params: { ...query, compact: 1, fields: "summary" },
            headers: scopeHeaders(scope),
        });
    }

    createTask(fields: Args, scope: Scope): Promise<unknown> {
        return this.post("/api/v1/tasks", fields, { headers: scopeHeaders(scope) });
    }

    /** Changes the given fields of a task. A `parentId` of 0 removes the parent; a missing one leaves it. */
    updateTask(id: number, fields: Args, scope: Scope): Promise<unknown> {
        return this.patch(`/api/v1/tasks/${id}`, fields, { headers: scopeHeaders(scope) });
    }

    createLink(from: number, link: { toTaskId: number; rel: string; label?: string }, scope: Scope): Promise<unknown> {
        return this.post(`/api/v1/tasks/${from}/links`, link, { headers: scopeHeaders(scope) });
    }

    deleteLink(link: number, scope: Scope): Promise<unknown> {
        return this.delete(`/api/v1/task-links/${link}`, { headers: scopeHeaders(scope) });
    }

    /** Adds and removes labels by name; the rest of the task's labels stay. */
    labelTask(id: number, change: { add?: string[]; remove?: string[] }, scope: Scope): Promise<unknown> {
        return this.put(`/api/v1/tasks/${id}/labels`, change, { headers: scopeHeaders(scope) });
    }
}

/** A whole number of the API: the connector's keys are digit strings, and the API takes numbers only. */
function whole(value: unknown, name: string): number {
    const number =
        typeof value === "number"
            ? value
            : typeof value === "string" && /^\d+$/.test(value)
              ? Number(value)
              : Number.NaN;

    if (!Number.isSafeInteger(number) || number < 0) {
        throw new Error(`the tracker's API takes a whole number at ${name}, not ${SafeJSON.stringify(value)}`);
    }

    return number;
}

function textOf(value: unknown): string | undefined {
    return typeof value === "string" && value !== "" ? value : undefined;
}

function namesOf(value: unknown): string[] | undefined {
    return Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : undefined;
}

function scopeOf(args: Args): Scope {
    const workspace = textOf(args.workspace);
    return workspace !== undefined ? { workspace } : {};
}

/**
 * The seconds a Retry-After header asks for: a delay in seconds, or an HTTP date (RFC 9110), read as the time left
 * until it. Undefined when the header says neither.
 */
export function retryAfterSeconds(header: string | undefined, now = Date.now()): number | undefined {
    const value = header?.trim();

    if (value === undefined || value === "") {
        return undefined;
    }

    if (/^\d+(\.\d+)?$/.test(value)) {
        return Number(value);
    }

    const at = Date.parse(value);
    return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now) / 1000));
}

/** The arguments that address the call (`kind`, `workspace`, `id`) are not fields of the task. */
const ADDRESS_KEYS = new Set(["kind", "workspace", "id"]);

/**
 * The fields of a create or an update, as the API takes them. It refuses a key it does not know, so only the task's
 * own fields go. A null parent goes as no key: the API reads a missing parent as "leave it".
 */
function fieldsOf(args: Args): Args {
    const fields: Args = {};

    for (const [key, value] of Object.entries(args)) {
        if (ADDRESS_KEYS.has(key) || value === undefined || (key === "parentId" && value === null)) {
            continue;
        }

        fields[key] = key === "parentId" ? whole(value, "parentId") : value;
    }

    return fields;
}

type ApiCall = (client: VitrinkaApiClient, args: Args) => Promise<unknown>;

/** Each call of the connector as one request of the API, by the tool and the kind it names. */
const API_CALLS: Record<string, ApiCall> = {
    "get task": (client, args) =>
        client.task(
            whole(args.id, "id"),
            {
                ...(Array.isArray(args.include) ? { include: args.include.map(String) } : {}),
                ...(textOf(args.lens) !== undefined ? { lens: textOf(args.lens) } : {}),
            },
            scopeOf(args)
        ),
    "list task": (client, args) =>
        client.tasks(
            String(args.project),
            {
                ...(args.parent !== undefined ? { parent: whole(args.parent, "parent") } : {}),
                ...(textOf(args.lens) !== undefined ? { lens: textOf(args.lens) } : {}),
                ...(args.limit !== undefined ? { limit: whole(args.limit, "limit") } : {}),
                ...(textOf(args.cursor) !== undefined ? { cursor: textOf(args.cursor) } : {}),
            },
            scopeOf(args)
        ),
    "create task": (client, args) => client.createTask(fieldsOf(args), scopeOf(args)),
    "update task": (client, args) => client.updateTask(whole(args.id, "id"), fieldsOf(args), scopeOf(args)),
    "create task_link": (client, args) =>
        client.createLink(
            whole(args.id, "id"),
            {
                toTaskId: whole(args.toTaskId, "toTaskId"),
                rel: String(args.rel),
                ...(textOf(args.label) !== undefined ? { label: textOf(args.label) } : {}),
            },
            scopeOf(args)
        ),
    "delete task_link": (client, args) => client.deleteLink(whole(args.id, "id"), scopeOf(args)),
    label_task: (client, args) => {
        const add = namesOf(args.add);
        const remove = namesOf(args.remove);
        return client.labelTask(
            whole(args.id, "id"),
            { ...(add !== undefined ? { add } : {}), ...(remove !== undefined ? { remove } : {}) },
            scopeOf(args)
        );
    },
};

function callNameOf(tool: TrackerTool, args: Args): string {
    return typeof args.kind === "string" ? `${tool} ${args.kind}` : tool;
}

/**
 * A refused request as the connector reads a refusal: what the call was for, then the tracker's own answer. Every 429
 * is marked rate_limited, whatever its text says, and names its Retry-After in seconds, because the pacing reads both
 * from the text.
 */
function refusalOf(error: unknown, what: string): Error {
    if (!(error instanceof ApiClientError)) {
        return error instanceof Error ? error : new Error(String(error));
    }

    const { responseData: answer, status, statusText } = error;
    const said = typeof answer === "string" ? answer.trim() : answer != null ? SafeJSON.stringify(answer) : "";
    const state = status !== undefined ? `${status}${statusText ? ` ${statusText}` : ""}` : error.message;
    const wait = retryAfterSeconds(error.headers?.get("retry-after") ?? undefined);
    const pause = wait !== undefined ? `Retry-After ${wait}; ` : "";
    const limited = status === 429 ? "rate_limited; " : "";

    return new Error(`${what}: ${limited}${pause}${(said || state).slice(0, 300)}`);
}

function answerOf(value: unknown, what: string): Answer {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${what}: no JSON in the answer (${String(value ?? "").slice(0, 200)})`);
    }

    return Object.fromEntries(Object.entries(value));
}

/** The door of one API client: each call of the connector is one request, paced when the tracker names a rate limit. */
export function apiDoor(client: VitrinkaApiClient, pacing?: PacingOptions): TrackerCall {
    return paced(async (tool: TrackerTool, args: Args, what: string): Promise<Answer> => {
        const request = API_CALLS[callNameOf(tool, args)];

        if (request === undefined) {
            throw new Error(`${what}: the tracker's API door has no request for ${callNameOf(tool, args)}`);
        }

        try {
            return answerOf(await request(client, args), what);
        } catch (error) {
            throw refusalOf(error, what);
        }
    }, pacing);
}

export const apiTransport: TrackerTransport<ApiSettings> = {
    settings: apiSettings,
    describe: ({ baseUrl }) => `the API at ${new URL(baseUrl).origin}`,
    async open({ baseUrl, token }, { pacing, timeoutMs, project }, pass) {
        const secret = await withVaultPurpose(VAULT_PURPOSE, () => resolveSecret(token));

        if (secret === undefined || secret === "") {
            throw new Error(
                `the tracker's API token is not in the vault (${token.path}). Save it with '${toolCommand("work connector api", "tracker", ...(project !== undefined ? ["--project", project] : []), "--base-url", baseUrl)}'.`
            );
        }

        return pass(apiDoor(new VitrinkaApiClient({ baseUrl, token: secret, timeoutMs }), pacing));
    },
};
