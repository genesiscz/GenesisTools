/**
 * The data hooks of the dashboard. Reads are queries keyed by method and params, so the live link can mark them
 * stale. A write shows its effect in the cached outlines at once, and a refused write puts the old rows back and
 * throws the store's own diagnostics.
 */
import {
    callWork,
    newRequestId,
    unwrapWork,
    WorkCallError,
    type WorkCallOptions,
    type WorkInput,
} from "@app/work/ui/lib/api";
import { moveInOutline, type OutlineMove, outlineParams, patchOutline, refineOutline } from "@app/work/ui/lib/outline";
import type { WorkSearch } from "@app/work/ui/lib/search";
import type { Reply } from "@genesiscz/utils/output/reply";
import type { WorkMethodName } from "@genesiscz/utils/work/api";
import type { WorkResults } from "@genesiscz/utils/work/handlers";
import type { ItemState } from "@genesiscz/utils/work/model/vocab";
import type { OutlineResult } from "@genesiscz/utils/work/tree";
import {
    keepPreviousData,
    type QueryClient,
    type QueryKey,
    queryOptions,
    useMutation,
    useQuery,
    useQueryClient,
} from "@tanstack/react-query";
import { useCallback } from "react";

export const workKeys = {
    all: ["work"] as const,
    /** Every query of one method. */
    of: (method: WorkMethodName) => ["work", method] as const,
    method: <M extends WorkMethodName>(method: M, params: WorkInput<M>) => ["work", method, params] as const,
};

/** The query of one read method. Its key starts with "work" and the method, so an event can mark it stale. */
export function workQuery<M extends WorkMethodName>(method: M, params: WorkInput<M>, call?: WorkCallOptions) {
    return queryOptions({
        queryKey: workKeys.method(method, params),
        queryFn: async () => unwrapWork(method, await callWork(method, params, call)),
    });
}

/** The reply of a write that the store took. `receipt.changes` is empty when the write changed nothing. */
export type WorkOk<M extends WorkMethodName> = Extract<Reply<WorkResults[M]>, { ok: true }>;

export interface WorkWrite<M extends WorkMethodName> {
    params: WorkInput<M>;
    call?: WorkCallOptions;
    /** What the cached outlines show until the reply is here. A refused write puts the old rows back. */
    optimistic?: (outline: OutlineResult) => OutlineResult;
}

function taken<M extends WorkMethodName>(method: M, reply: Reply<WorkResults[M]>): WorkOk<M> {
    if (!reply.ok) {
        throw new WorkCallError(method, reply.diagnostics);
    }

    return reply;
}

/**
 * One write through the web door. It carries a request id, so the live link drops the echo of this tab's own write.
 * After the reply, or a failure, every work query is marked stale: the store is the truth, the cache only bridges
 * the wait. A dry run touches no cache.
 */
export async function writeWork<M extends WorkMethodName>(
    client: QueryClient,
    method: M,
    write: WorkWrite<M>
): Promise<WorkOk<M>> {
    if (write.call?.dryRun === true) {
        return taken(method, await callWork(method, write.params, write.call));
    }

    const call: WorkCallOptions = { ...write.call, request: write.call?.request ?? newRequestId() };
    const outlines = workKeys.of("outline");
    let before: [QueryKey, OutlineResult | undefined][] = [];

    if (write.optimistic !== undefined) {
        const optimistic = write.optimistic;
        await client.cancelQueries({ queryKey: outlines });
        before = client.getQueriesData<OutlineResult>({ queryKey: outlines });
        client.setQueriesData<OutlineResult>({ queryKey: outlines }, (old) =>
            old === undefined ? old : optimistic(old)
        );
    }

    try {
        return taken(method, await callWork(method, write.params, call));
    } catch (error) {
        for (const [key, data] of before) {
            client.setQueryData(key, data);
        }

        throw error;
    } finally {
        void client.invalidateQueries({ queryKey: workKeys.all });
    }
}

/** The tree of a project for the URL's search. The rows of the last search stay while the next one loads. */
export function useOutline(project: string, search: WorkSearch) {
    const { for: forWhom, dueFrom, dueTo } = search;
    const select = useCallback(
        (data: OutlineResult) => refineOutline(data, { for: forWhom, dueFrom, dueTo }),
        [forWhom, dueFrom, dueTo]
    );

    return useQuery({
        ...workQuery("outline", outlineParams(project, search), { project }),
        select,
        placeholderData: keepPreviousData,
    });
}

/** One item with its path, its children, its references and its log. */
export function useItem(ref: string | undefined) {
    return useQuery({ ...workQuery("show", { ref: ref ?? "" }), enabled: ref !== undefined });
}

/** The counts per state, type, severity, tag and worker of a project, or of one subtree. */
export function useFacets(project: string, root?: string) {
    return useQuery(workQuery("facets", root === undefined ? { project } : { project, root }, { project }));
}

/** Any write method. Pass `optimistic` when the outline can show the effect before the reply. */
export function useWorkWrite<M extends WorkMethodName>(method: M) {
    const client = useQueryClient();
    return useMutation({ mutationFn: (write: WorkWrite<M>) => writeWork(client, method, write) });
}

/** A move in the tree or the order. The cached outlines show it at once. */
export function useMove(project: string) {
    const client = useQueryClient();
    return useMutation({
        mutationFn: (move: OutlineMove) =>
            writeWork(client, "move", {
                params: move,
                call: { project },
                optimistic: (outline) => moveInOutline(outline, move),
            }),
    });
}

/** The state an item has after each verb of the store's transition table. */
export const VERB_STATE = {
    accept: "open",
    claim: "active",
    release: "open",
    finish: "done",
    drop: "dropped",
    reopen: "reopened",
} as const satisfies Partial<Record<WorkMethodName, ItemState>>;

export type StateVerb = keyof typeof VERB_STATE;

function refsOf(params: { ref: string } | { refs: string[] }): string[] {
    return "refs" in params ? params.refs : [params.ref];
}

/** A verb that changes the state. The cached outlines show the new state at once, with the counts above it. */
export function useStateVerb<V extends StateVerb>(verb: V, project: string) {
    const client = useQueryClient();
    return useMutation({
        mutationFn: (write: { params: WorkInput<V>; call?: WorkCallOptions }) =>
            writeWork<V>(client, verb, {
                params: write.params,
                call: { project, ...write.call },
                optimistic: (outline) => patchOutline(outline, refsOf(write.params), { state: VERB_STATE[verb] }),
            }),
    });
}
