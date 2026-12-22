import { randomUUID } from "node:crypto";
import { untilAborted, withTimeout } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import type { compareExcerptSelection } from "../polish/excerpt-selector";
import {
    type Compute,
    choices,
    digest,
    encode,
    fail,
    type Profile,
    parse,
    submissionSchema,
    validateResult,
} from "./contract";
import type { WorkerBinding } from "./local";

const { log } = logger.scoped("meetings-selection");

export interface Selector {
    id: string;
    choose(request: {
        candidates: z.infer<typeof choices>["candidates"];
        signal: AbortSignal;
        maxOutputTokens: 256;
        retries: 0;
    }): Promise<unknown>;
    dispose(): void | Promise<void>;
}
export interface SelectionOptions {
    profile: Profile;
    approved: () => boolean;
    open: (signal: AbortSignal) => Promise<Selector>;
    /** The longest wait for the selector's teardown. After it the job fails and frees its slot. */
    disposeMs?: number;
}
const keys = z.array(z.number().int().nonnegative()).max(12);

/**
 * A pending provider teardown must not consume the host's execution slot indefinitely. It returns false when
 * the job's deadline ends the wait, and throws when the teardown is stuck or failed on its own.
 */
async function release(selector: Selector, { deadlineMs, disposeMs }: { deadlineMs: number; disposeMs: number }) {
    const untilDeadline = Math.max(1, deadlineMs - Date.now());
    const expired = new Error("selector teardown stuck");
    try {
        await withTimeout(Promise.resolve(selector.dispose()), Math.min(disposeMs, untilDeadline), expired);
        return true;
    } catch (error) {
        if (error !== expired || disposeMs < untilDeadline) {
            throw error;
        }
        return false;
    }
}

// A provider can ignore cancellation while it is still opening. Detach only that
// wait, before passing it any candidates. Dispose a late handle exactly once.
async function openSelector(open: SelectionOptions["open"], signal: AbortSignal, disposeMs: number) {
    const pending = open(signal);
    try {
        return await untilAborted(pending, signal);
    } catch (error) {
        if (signal.aborted) {
            // The caller has already cancelled. Observe late open and disposal failures too.
            void pending
                // The detached handle has no job left to wait for, so only the teardown bound applies.
                .then((late) => release(late, { deadlineMs: Number.POSITIVE_INFINITY, disposeMs }))
                .catch((late) => log.warn({ error: late }, "late selector open or disposal failed after cancellation"));
        }
        throw error;
    }
}

/** The owner supplies a single bounded binding. There is no automatic provider fallback. */
export function selectionWorker({ profile, approved, open, disposeMs = 5000 }: SelectionOptions): WorkerBinding {
    return {
        profile,
        async execute({ body, submission }, { signal, deadlineMs }) {
            if (!approved() || submission.spec.kind !== "select") {
                return fail("unavailable");
            }
            const { candidates } = choices.parse(parse(body));
            signal.throwIfAborted();
            const selector = await openSelector(open, signal, disposeMs);
            let selected: number[];
            let released = false;
            try {
                if (!approved() || selector.id !== profile.id) {
                    return fail("unavailable");
                }
                signal.throwIfAborted();
                const response = keys.safeParse(
                    await untilAborted(
                        selector.choose({ candidates, signal, maxOutputTokens: 256, retries: 0 }),
                        signal
                    )
                );
                if (!approved() || !response.success) {
                    return fail("invalid");
                }
                selected = response.data;
            } finally {
                released = await release(selector, { deadlineMs, disposeMs });
            }

            signal.throwIfAborted();
            if (!released) {
                return fail("timeout");
            }
            return approved() ? { kind: "select", keys: selected } : fail("unavailable");
        },
    };
}

type Binding = Parameters<typeof compareExcerptSelection>[0]["binding"];
/** The selector has no access to the document, underlying record, citation or action owner. */
export function excerptBinding({
    compute,
    profile,
    languages,
}: {
    compute: Compute;
    profile: Profile;
    languages: readonly string[];
}): Binding {
    return {
        languages,
        async select({ passages, signal }) {
            const body = encode({ candidates: passages.map((passage, key) => ({ key, excerpt: passage.text })) });
            const submission = submissionSchema.parse({
                v: 1,
                intent: randomUUID(),
                createdMs: Date.now(),
                profile: profile.id,
                spec: { kind: "select", format: "json", choices: passages.length },
                bytes: body.length,
                sha256: digest(body),
            });
            try {
                const raw = await compute.run(
                    { submission, body },
                    { signal, deadlineMs: Date.now() + 2000, onProgress: () => {} }
                );
                const result = validateResult({ raw, submission, profile });
                if (result?.output.kind !== "select") {
                    throw new Error("Excerpt comparison unavailable");
                }
                const selected = new Set(result.output.keys);
                return passages.map(({ id }, index) => ({ id, choice: selected.has(index) ? "keep" : "unknown" }));
            } finally {
                body.fill(0);
            }
        },
    };
}
