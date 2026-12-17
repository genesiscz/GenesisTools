/**
 * The one client of the web door. Every call is typed by the method table, with type-only imports, so the browser
 * bundle carries no server code and a changed result shape stops this file from compiling.
 */
import { SafeJSON } from "@genesiscz/utils/json";
import type { Diagnostic, Reply } from "@genesiscz/utils/output/reply";
import type { WorkMethodName, workMethods } from "@genesiscz/utils/work/api";
import type { WorkResults } from "@genesiscz/utils/work/handlers";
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

/** A call that the store refused (`diagnostics` from its reply) or that the door refused (`status`). */
export class WorkCallError extends Error {
    readonly method: string;
    readonly diagnostics: Diagnostic[];
    readonly status?: number;

    constructor(method: string, diagnostics: Diagnostic[], status?: number) {
        super(diagnostics.map((d) => d.message).join(" ") || `work ${method} failed`);
        this.name = "WorkCallError";
        this.method = method;
        this.diagnostics = diagnostics;
        this.status = status;
    }
}

/** What a call that never reached the server was: a write, a dry-run check or a read. */
export type OfflineKind = "write" | "check" | "read";

/** Why a call never reached the server, as a sentence of its own: a line that already says what stayed puts it after. */
export const OFFLINE_REASON = "The dashboard server cannot be reached.";

const OFFLINE_WORDS: Record<OfflineKind, string> = {
    // What happens to the typed words is the caller's to say (failureWords): a drag or a button typed nothing (Y-04).
    write: "Not saved: the dashboard server cannot be reached.",
    check: "Not checked: the dashboard server cannot be reached, so the store could not check this yet.",
    // Only the screen knows whether it keeps an earlier read, so a read's own words never claim it (Y-01, ReadError).
    read: "Not read: the dashboard server cannot be reached.",
};

/**
 * The request never reached the dashboard server (no network, the server stopped). A read says "Not read" and a
 * write "Not saved" (W-05): a write carries a request id (writeWork gives each one), a check is a dry run.
 */
export class WorkOfflineError extends Error {
    readonly method: string;
    readonly kind: OfflineKind;
    /** The cause alone, without what was lost: "The dashboard server cannot be reached." */
    readonly reason = OFFLINE_REASON;

    constructor(method: string, kind: OfflineKind, cause: unknown) {
        super(OFFLINE_WORDS[kind], { cause });
        this.name = "WorkOfflineError";
        this.method = method;
        this.kind = kind;
    }
}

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

interface DoorRefusal {
    error?: string;
    message?: string;
}

export async function callWork<M extends WorkMethodName>(
    method: M,
    params: WorkInput<M>,
    call: WorkCallOptions = {}
): Promise<Reply<WorkResults[M]>> {
    return SafeJSON.parse(await postWork(method, params, call), { strict: true });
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
    return SafeJSON.parse(await postWork(method, params, call), { strict: true });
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

/** One POST to the door; the body text of a 2xx answer. A refusal throws a WorkCallError. */
async function postWork(method: string, params: unknown, call: WorkCallOptions): Promise<string> {
    if (call.request !== undefined) {
        rememberRequest(call.request);
    }

    let response: Response;

    try {
        response = await fetch(`/api/work/call/${method}`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-work-surface": "web" },
            body: SafeJSON.stringify({ params, call }, { strict: true }),
        });
    } catch (error) {
        // The request never reached the dashboard server (no network, the server stopped): say so in words (W3-11).
        const kind: OfflineKind = call.dryRun === true ? "check" : call.request !== undefined ? "write" : "read";
        throw new WorkOfflineError(method, kind, error);
    }

    const text = await response.text();

    if (!response.ok) {
        let refusal: DoorRefusal = {};

        try {
            refusal = SafeJSON.parse(text, { strict: true });
        } catch (error) {
            console.debug("[work] a refusal that is not JSON", error);
        }

        throw new WorkCallError(
            method,
            [
                {
                    code: refusal.error ?? "http",
                    severity: "error",
                    message: refusal.message ?? `HTTP ${response.status}`,
                },
            ],
            response.status
        );
    }

    return text;
}

/** The data of a reply; a refused reply throws its diagnostics. */
export function unwrapWork<T>(method: string, reply: Reply<T>): T {
    if (!reply.ok) {
        throw new WorkCallError(method, reply.diagnostics);
    }

    return reply.data;
}
