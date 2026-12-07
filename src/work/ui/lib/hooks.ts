import { callWork, unwrapWork, type WorkCallOptions, type WorkInput } from "@app/work/ui/lib/api";
import type { WorkMethodName } from "@genesiscz/utils/work/api";
import { queryOptions } from "@tanstack/react-query";

export const workKeys = {
    all: ["work"] as const,
    method: <M extends WorkMethodName>(method: M, params: WorkInput<M>) => ["work", method, params] as const,
};

/** The query of one read method. Its key starts with "work" and the method, so an event can mark it stale. */
export function workQuery<M extends WorkMethodName>(method: M, params: WorkInput<M>, call?: WorkCallOptions) {
    return queryOptions({
        queryKey: workKeys.method(method, params),
        queryFn: async () => unwrapWork(method, await callWork(method, params, call)),
    });
}
