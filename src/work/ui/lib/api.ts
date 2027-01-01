/**
 * The one client of the web door. Every call is typed by the method table, with type-only imports, so the browser
 * bundle carries no server code and a changed result shape stops this file from compiling.
 */
import { workClient } from "@app/work/ui/lib/connection";
import type { Reply } from "@genesiscz/utils/output/reply";
import type { WorkMethodName, workMethods } from "@genesiscz/utils/work/api";
import type { WorkResults } from "@genesiscz/utils/work/handlers";
import { WorkCallError } from "@genesiscz/utils/work/remote/client";
import type { z } from "zod";

/** What a caller writes: the params before their defaults. */
export type WorkInput<M extends WorkMethodName> = z.input<(typeof workMethods)[M]["params"]>;

export interface WorkCallOptions {
    /** An id of this write. The events stream repeats it, so the tab can drop the echo of its own write. */
    request?: string;
    dryRun?: boolean;
    /** The owner's own words, for a rule that asks for them. */
    ownerSaid?: string;
    /** The project the person looks at; the write is recorded there. */
    project?: string;
}

// The errors of a call live with the fetch client of a work server; every screen imports them from here.
export {
    OFFLINE_REASON,
    type OfflineKind,
    WorkCallError,
    WorkOfflineError,
} from "@genesiscz/utils/work/remote/client";

const OWN_REQUESTS_KEPT = 256;
const ownRequests = new Set<string>();

/** One call of this tab, as `onWorkCall` hears it after it ended. */
export interface WorkCallRecord {
    method: string;
    /** The items the call named, else the item it made. */
    refs: string[];
    /** The round trip of the request, in ms. */
    ms: number;
    ok: boolean;
    /** The call changes the store: not a read method, and not a dry run. */
    write: boolean;
    /** The request id of the write; "" when the call had none. */
    request: string;
    /** Why the call was refused or lost; absent when it was taken. */
    reason?: string;
}

/**
 * The read methods of the method table, the set the HTTP door treats as no write. The browser bundle carries no server
 * code, so the names stand here; `foundation.test.ts` fails when they differ from the table.
 */
export const WORK_READ_NAMES = [
    "about",
    "agents",
    "aiUsage",
    "changes",
    "config",
    "connectorCheck",
    "connectorShow",
    "context",
    "count",
    "facets",
    "integrations",
    "list",
    "myGet",
    "openers",
    "outbox",
    "outline",
    "outside",
    "people",
    "projects",
    "readers",
    "reminderDraft",
    "routines",
    "sessions",
    "show",
    "sprints",
    "tags",
    "tree",
    "triage",
    "triggers",
    "uiGet",
    "waits",
    "watching",
    "week",
] as const satisfies readonly WorkMethodName[];

export type WorkReadName = (typeof WORK_READ_NAMES)[number];

export const WORK_READ_METHODS: ReadonlySet<string> = new Set(WORK_READ_NAMES);

const callListeners = new Set<(call: WorkCallRecord) => void>();

/** Hears every call of this tab once, after it ended. */
export function onWorkCall(listener: (call: WorkCallRecord) => void): () => void {
    callListeners.add(listener);
    return () => callListeners.delete(listener);
}

function emitCall(record: WorkCallRecord): void {
    for (const listener of callListeners) {
        try {
            listener(record);
        } catch (error) {
            // A listener that throws must not turn a taken write into a failed one.
            console.debug("[work] a call listener failed", error);
        }
    }
}

function fieldOf(value: unknown, name: string): unknown {
    return typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;
}

function refsOf(params: unknown, data: unknown): string[] {
    const many = fieldOf(params, "refs");
    const named = [fieldOf(params, "ref"), ...(Array.isArray(many) ? many : [])].filter(
        (ref): ref is string => typeof ref === "string"
    );

    if (named.length > 0) {
        return named;
    }

    const made = fieldOf(data, "ref");

    if (typeof made === "string") {
        return [made];
    }

    // An add answers with the items it made.
    const items = fieldOf(data, "items");
    return (Array.isArray(items) ? items : []).flatMap((item) => {
        const id = fieldOf(item, "id");
        return typeof id === "string" ? [id] : [];
    });
}

/** A new id for one write of this tab. */
export function newRequestId(): string {
    return `web_${crypto.randomUUID()}`;
}

/** True for the request id of a write that this tab sent; a call inside a batch carries the batch's id and "#<n>". */
export function isOwnRequest(request: string): boolean {
    return ownRequests.has(request) || ownRequests.has(request.replace(/#\d+$/, ""));
}

function rememberRequest(request: string): void {
    ownRequests.add(request);

    if (ownRequests.size > OWN_REQUESTS_KEPT) {
        const oldest = ownRequests.values().next().value;

        if (oldest !== undefined) {
            ownRequests.delete(oldest);
        }
    }
}

export async function callWork<M extends WorkMethodName>(
    method: M,
    params: WorkInput<M>,
    call: WorkCallOptions = {}
): Promise<Reply<WorkResults[M]>> {
    // The server runs the method table these types come from; the client checks the envelope of the reply.
    return (await postWork(method, params, call)) as Reply<WorkResults[M]>;
}

/**
 * A call to a method that this build's table may not have yet: a newer store, or one that another change adds. The
 * data is unknown, so the caller narrows it. A door without the method refuses with `unknown-method`
 * (`isMissingMethod`), and the caller falls back.
 */
export async function callWorkLoose(
    method: string,
    params: Record<string, unknown>,
    call: WorkCallOptions = {}
): Promise<Reply<unknown>> {
    return postWork(method, params, call);
}

/** True when the door or the store does not know the method that was called. */
export function isMissingMethod(error: unknown): boolean {
    return (
        error instanceof WorkCallError &&
        error.diagnostics.some(
            (diagnostic) => diagnostic.code === "unknown-method" || diagnostic.code === "UNKNOWN_METHOD"
        )
    );
}

/**
 * One call to the work server of this tab (`connection.ts` names it). A refusal throws a WorkCallError, no answer a
 * WorkOfflineError that says whether a write, a check or a read was lost.
 */
async function postWork(method: string, params: unknown, call: WorkCallOptions): Promise<Reply<unknown>> {
    if (call.request !== undefined) {
        rememberRequest(call.request);
    }

    let started = performance.now();
    const record = (ok: boolean, data: unknown, reason?: string): void =>
        emitCall({
            method,
            refs: refsOf(params, data),
            ms: performance.now() - started,
            ok,
            write: !WORK_READ_METHODS.has(method) && call.dryRun !== true,
            request: call.request ?? "",
            ...(reason === undefined ? {} : { reason }),
        });
    let reply: Reply<unknown>;

    try {
        // Discovery can fail too: the status bar and the toast must hear that the write was not sent.
        const client = await workClient();
        started = performance.now();
        reply = await client.call(method, params, { call });
    } catch (error) {
        record(false, undefined, error instanceof Error ? error.message : String(error));
        throw error;
    }

    if (reply.ok) {
        record(true, reply.data);
    } else {
        record(false, undefined, reply.diagnostics.map((diagnostic) => diagnostic.message).join("; "));
    }

    return reply;
}

/** The data of a reply; a refused reply throws its diagnostics. */
export function unwrapWork<T>(method: string, reply: Reply<T>): T {
    if (!reply.ok) {
        throw new WorkCallError(method, reply.diagnostics);
    }

    return reply.data;
}
