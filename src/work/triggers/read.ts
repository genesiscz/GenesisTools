/**
 * What the trigger kinds share: one read per target within a short window, a read that stops when the run's signal
 * aborts, and the events of a pull or merge request, which a GitLab MR and a GitHub PR both answer.
 */
import type { CiStatus } from "@genesiscz/utils/git/origins/prs";
import { SafeJSON } from "@genesiscz/utils/json";
import type {
    TriggerDef,
    TriggerEventSpec,
    TriggerKind,
    TriggerObservation,
} from "@genesiscz/utils/work/triggers/types";

/**
 * A read shared by every trigger on the same target within `ttlMs`. A failed read is not kept, nor one whose
 * signal aborted first (the next trigger starts a fresh read rather than wait on the stalled one), and an entry
 * older than `ttlMs` is dropped when a new one is added, so a long-running process does not keep every target.
 */
export function readOnce<T>(ttlMs = 30_000): (key: string, read: () => Promise<T>, signal?: AbortSignal) => Promise<T> {
    const memo = new Map<string, { at: number; value: Promise<T> }>();
    const forget = (key: string, value: Promise<T>) => {
        if (memo.get(key)?.value === value) {
            memo.delete(key);
        }
    };

    return (key, read, signal) => {
        const now = Date.now();
        const held = memo.get(key);

        if (held !== undefined && now - held.at < ttlMs) {
            return held.value;
        }

        for (const [old, entry] of memo) {
            if (now - entry.at >= ttlMs) {
                memo.delete(old);
            }
        }

        const value = read();
        let settled = false;
        memo.set(key, { at: now, value });
        value.then(
            () => {
                settled = true;
            },
            () => forget(key, value)
        );
        signal?.addEventListener("abort", () => settled || forget(key, value), { once: true });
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
    // Evidence that an item is done: nobody waits for the review any more, or the request itself is over.
    { id: "ended", label: "is merged or closed" },
    { id: "review-done", label: "has its review", arg: "user" },
    // CI events (w_9lvdobmb): the rolled-up pipeline or checks of the request's head commit.
    { id: "pipeline-passed", label: "pipeline passes" },
    { id: "pipeline-failed", label: "pipeline fails" },
] as const satisfies readonly TriggerEventSpec[];

/** The CI status each pipeline event waits for, and the word its text says. */
const CI_EVENTS: Record<string, { status: CiStatus; word: string }> = {
    "pipeline-passed": { status: "success", word: "passed" },
    "pipeline-failed": { status: "failed", word: "failed" },
};

/** What a pull or merge request answers, read once per observe. */
export interface PrFacts {
    /** "owner/repo#42" or "group/project!17". */
    name: string;
    state: "open" | "merged" | "closed";
    sha: string;
    /**
     * The users whose approval stands, and the forge's verdict on the review as a whole: true approved, false not
     * (yet) approved, null when the forge gives none (a GitHub repository that requires no review).
     */
    approvals(): Promise<{ by: string[]; decided: boolean | null }>;
    /** The users, and on GitHub the teams, whose review the request still waits for. */
    reviewersAsked(): Promise<string[]>;
    /** The head commit's pipeline or checks rolled into one status; null when it has none. */
    ci(): Promise<CiStatus | null>;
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

    if (def.on === "ended" || (def.on === "review-done" && facts.state !== "open")) {
        const how = facts.state === "merged" ? "was merged" : "was closed without a merge";
        return facts.state === "open" ? wait : fire(`${facts.name} ${how}`);
    }

    if (def.on === "review-done") {
        const asked = await facts.reviewersAsked();
        const wanted = def.arg?.toLowerCase();

        if (wanted === undefined) {
            return asked.length === 0 ? fire(`${facts.name} waits for no review any more`) : wait;
        }

        const waits = asked.some((user) => user.toLowerCase() === wanted);
        return waits ? wait : fire(`${facts.name} waits for no review by ${def.arg} any more`);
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

        if (wanted !== undefined) {
            const by = approvals.by.find((user) => user.toLowerCase() === wanted);
            return by !== undefined ? fire(`${facts.name} was approved by ${by}`) : wait;
        }

        // Without a user the review as a whole must be approved; one approval counts only where the forge has no verdict.
        const approved = approvals.decided ?? approvals.by.length > 0;
        const by = approvals.by.length > 0 ? approvals.by.join(", ") : "its reviewers";
        return approved ? fire(`${facts.name} was approved by ${by}`) : wait;
    }

    const ciEvent = CI_EVENTS[def.on];

    if (ciEvent !== undefined) {
        // A pipeline that already ended as wanted counts on the first look, as merged does; a new commit's run starts over.
        return (await facts.ci()) === ciEvent.status
            ? fire(`${facts.name}'s pipeline ${ciEvent.word} on ${facts.sha.slice(0, 8)}`)
            : wait;
    }

    return { ok: false, error: `no event ${def.on} on a pull request`, retryable: false };
}

/** A trigger kind over the issues of one forge: the one event is that the issue is closed. */
export function issueKind<Target>(spec: {
    id: string;
    label: string;
    /** null: not the URL of such an issue. */
    parse(input: string): { target: Target; url: string; name: string } | null;
    /** How it was closed ("was closed as not planned"); null while it is open. */
    closed(target: Target): Promise<string | null>;
}): TriggerKind {
    const once = readOnce<string | null>();

    return {
        id: spec.id,
        label: spec.label,
        events: [{ id: "closed", label: "is closed" }],
        network: true,
        accepts: (input) => spec.parse(input.trim()) !== null,
        async normalize(input) {
            const parsed = spec.parse(input.trim());
            return parsed === null
                ? { ok: false, error: `${input} is not a ${spec.label}: give its URL.` }
                : { ok: true, target: parsed.url, label: parsed.name };
        },
        async observe(def, _previous, { signal }) {
            const parsed = spec.parse(def.target);

            if (parsed === null) {
                return { ok: false, error: `${def.target} is not the URL of a ${spec.label}`, retryable: false };
            }

            const how = await untilAborted(
                signal,
                once(def.target, () => spec.closed(parsed.target), signal)
            );
            const fired = how === null ? null : { event: def.on, text: `${parsed.name} ${how}` };
            return { ok: true, snapshot: how === null ? "open" : "closed", fired };
        },
    };
}
