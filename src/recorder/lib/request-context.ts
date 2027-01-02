import { AsyncLocalStorage } from "node:async_hooks";
import type { RpcProgress } from "@genesiscz/utils/rpc/peer";
import type { ChangeWriter } from "./edit-session";

/** What a call of the recorder service can do beside its answer: be cancelled, and say how far it is. */
export interface RequestContext {
    signal?: AbortSignal;
    progress?: (update: RpcProgress) => void;
    /** Who asked, when it is not an agent: the editor window that called a Movie method. */
    writer?: ChangeWriter;
}

const request = new AsyncLocalStorage<RequestContext>();

/**
 * Runs `work` for one request. The REPL's Movie methods reach the edit and the reads of a movie through layers that take
 * neither a signal nor a progress, so the service sets both once around each request instead. Inside of another request it
 * keeps what that one has.
 */
export function withRequest<T>(context: RequestContext, work: () => T): T {
    return request.run({ ...request.getStore(), ...context }, work);
}

/** The cancel of the request this runs for, for a process that takes a signal. */
export function requestSignal(): AbortSignal | undefined {
    return request.getStore()?.signal;
}

/** Who makes the changes of this request. A Movie method is an agent's, unless an editor window called it. */
export function requestWriter(): ChangeWriter {
    return request.getStore()?.writer ?? { by: "agent" };
}

/** Throws the cancel of the request this runs for (an RpcError of code 1013 from the service), if it came. */
export function throwIfRequestCancelled(): void {
    requestSignal()?.throwIfAborted();
}

/** Says how far a long read is, one time for each whole per cent. Nobody hears it outside of a request. */
export function readProgress(label: string): (done: number, total: number) => void {
    let said = -1;

    return (done, total) => {
        const percent = Math.floor((done / Math.max(1, total)) * 100);

        if (percent > said) {
            said = percent;
            request.getStore()?.progress?.({ fraction: percent / 100, label });
        }
    };
}
