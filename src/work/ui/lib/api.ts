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

    return (await workClient()).call(method, params, { call });
}

/** The data of a reply; a refused reply throws its diagnostics. */
export function unwrapWork<T>(method: string, reply: Reply<T>): T {
    if (!reply.ok) {
        throw new WorkCallError(method, reply.diagnostics);
    }

    return reply.data;
}
