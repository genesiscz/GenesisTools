import { serialize } from "node:v8";
import { mapPool } from "@genesiscz/utils/async";
import { sha256Json } from "@genesiscz/utils/hash";
import type { Operation } from "../modes/catalog";
import { meetingParts } from "../modes/parts";
import { type ProbeResult, type ProbeScope, ProbeSession } from "./ProbeSession";

export interface ComparisonAdapter<I, O> {
    id: string;
    version: number;
    run: (input: I, scope: ProbeScope) => Promise<ProbeResult<O>>;
}
export async function probe<I, O>({
    operation,
    input,
    upstream,
    expectedDigest,
    adapters,
    jobs = 1,
    timeoutMs = 30000,
    signal,
    session = new ProbeSession(),
    observe,
}: {
    operation: Operation;
    input: I;
    upstream: readonly string[];
    expectedDigest?: string;
    adapters: readonly ComparisonAdapter<I, O>[];
    jobs?: number;
    timeoutMs?: number;
    session?: ProbeSession;
    signal?: AbortSignal;
    observe?: Parameters<ProbeSession["execute"]>[0]["observe"];
}) {
    // Snapshot the descriptors now. A caller that changes a queued adapter cannot make it answer for another arm.
    const submittedAdapters = adapters.map((adapter) => ({
        id: adapter.id,
        version: adapter.version,
        run: adapter.run.bind(adapter),
    }));
    if (!adapters.length || new Set(submittedAdapters.map((a) => a.id)).size !== adapters.length) {
        throw new Error("empty or duplicate adapter list");
    }
    if (
        !Number.isSafeInteger(jobs) ||
        jobs < 1 ||
        jobs > 4 ||
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 1 ||
        timeoutMs > 300000
    ) {
        throw new Error("invalid probe limits");
    }
    for (const a of submittedAdapters) {
        if (
            !meetingParts[operation].ids.some((id) => id === a.id) ||
            !Number.isSafeInteger(a.version) ||
            a.version < 1
        ) {
            throw new Error("unknown or unversioned adapter");
        }
    }
    const frozen = structuredClone(input);
    // The structured payload preserves typed-array kinds, missing keys and non-JSON values.
    const inputDigest = Bun.SHA256.hash(serialize(frozen), "hex");
    if (expectedDigest !== undefined && expectedDigest !== inputDigest) {
        throw new Error("wrong input digest");
    }
    const dependencies = [...upstream];
    const submitted = performance.now();
    // A timer can wake fractionally before the wall-clock limit. Once it
    // fires, even work still in the queue must see that same terminal event.
    const deadline = AbortSignal.timeout(timeoutMs);
    const generation = session.generation;
    return mapPool({
        items: submittedAdapters,
        jobs,
        task: async (adapter) => {
            const { id, version } = adapter;
            const key = sha256Json([operation, id, version, inputDigest, dependencies]);
            const result = await session.execute<O>({
                key,
                id,
                operation,
                submitted,
                generation,
                deadline,
                timeoutMs,
                signal,
                observe,
                run: (scope) => adapter.run(structuredClone(frozen), scope),
            });
            return { ...result, version, inputDigest, dependencies, key };
        },
    });
}
