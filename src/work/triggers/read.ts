/**
 * What the trigger kinds share: one read per target within a short window, a read that stops when the run's signal
 * aborts, and the events of a pull or merge request, which a GitLab MR and a GitHub PR both answer.
 */
import { SafeJSON } from "@genesiscz/utils/json";
import type { TriggerDef, TriggerEventSpec, TriggerObservation } from "@genesiscz/utils/work/triggers/types";

/** A read shared by every trigger on the same target in one run; a failed read is not kept. */
export function readOnce<T>(ttlMs = 30_000): (key: string, read: () => Promise<T>) => Promise<T> {
    const memo = new Map<string, { at: number; value: Promise<T> }>();

    return (key, read) => {
        const now = Date.now();
        const held = memo.get(key);

        if (held !== undefined && now - held.at < ttlMs) {
            return held.value;
        }

        const value = read();
        memo.set(key, { at: now, value });
        value.catch(() => memo.delete(key));
        return value;
    };
}

/** The work's result, or a rejection as soon as the signal aborts (the run's 20 s per trigger). */
export function untilAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
    if (signal.aborted) {
        return Promise.reject(new Error("the read took too long and was stopped"));
    }

    return new Promise<T>((resolve, reject) => {
        const stop = () => reject(new Error("the read took too long and was stopped"));
        signal.addEventListener("abort", stop, { once: true });
        work.then(
            (value) => {
                signal.removeEventListener("abort", stop);
                resolve(value);
            },
            (error: unknown) => {
                signal.removeEventListener("abort", stop);
                reject(error);
            }
        );
    });
}

export const PR_EVENTS = [
    { id: "merged", label: "merged" },
    { id: "approved", label: "approved", arg: "user" },
    { id: "new-commit", label: "gets a new commit" },
    { id: "closed", label: "closed without a merge" },
] as const satisfies readonly TriggerEventSpec[];

/** What a pull or merge request answers, read once per observe. */
export interface PrFacts {
    /** "owner/repo#42" or "group/project!17". */
    name: string;
    state: "open" | "merged" | "closed";
    sha: string;
    /** The users whose approval stands; decided is true when the forge says the review is approved as a whole. */
    approvals(): Promise<{ by: string[]; decided: boolean }>;
}

function previousSha(previous: string | null): string | null {
    if (previous === null) {
        return null;
    }

    try {
        const parsed: unknown = SafeJSON.parse(previous, { strict: true });
        return typeof parsed === "object" && parsed !== null && "sha" in parsed && typeof parsed.sha === "string"
            ? parsed.sha
            : null;
    } catch {
        return null;
    }
}

/** The PR_EVENTS of one request; the snapshot keeps the state and the head commit. */
export async function observePr(def: TriggerDef, previous: string | null, facts: PrFacts): Promise<TriggerObservation> {
    const snapshot = SafeJSON.stringify({ state: facts.state, sha: facts.sha });
    const fire = (text: string): TriggerObservation => ({ ok: true, snapshot, fired: { event: def.on, text } });
    const wait: TriggerObservation = { ok: true, snapshot, fired: null };

    if (def.on === "merged") {
        return facts.state === "merged" ? fire(`${facts.name} was merged`) : wait;
    }

    if (def.on === "closed") {
        return facts.state === "closed" ? fire(`${facts.name} was closed without a merge`) : wait;
    }

    if (def.on === "new-commit") {
        const before = previousSha(previous);
        return before !== null && before !== facts.sha
            ? fire(`${facts.name} got a new commit ${facts.sha.slice(0, 8)}`)
            : wait;
    }

    if (def.on === "approved") {
        const approvals = await facts.approvals();
        const wanted = def.arg?.toLowerCase();
        const by =
            wanted !== undefined
                ? approvals.by.find((user) => user.toLowerCase() === wanted)
                : (approvals.by[0] ?? (approvals.decided ? "its reviewers" : undefined));
        return by !== undefined ? fire(`${facts.name} was approved by ${by}`) : wait;
    }

    return { ok: false, error: `no event ${def.on} on a pull request`, retryable: false };
}
