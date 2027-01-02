import { decisionFiles } from "@app/question/lib/decisions/read";
import type { WidgetInboxWindow } from "@app/question/lib/inbox/unread";
import { questionStamp } from "@app/question/lib/read-model";
import { databaseStamp } from "@genesiscz/utils/database/read-snapshot";
import { fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { workDbPath } from "@genesiscz/utils/work/store/db";
import { realWidgetSources, type WidgetSources } from "./snapshot";

/** Answers kept for one state of a store: the 16 warm sessions and the ones the user opened since it changed. */
const KEPT = 64;

/**
 * `read` again only when `stamp` moved or for arguments it did not answer yet. The stamp is taken before the read, so a
 * write that lands during the read leaves a newer stamp and the next call reads again.
 */
function remembered<Args extends unknown[], Value>({
    stamp,
    key,
    read,
}: {
    stamp: () => string;
    key: (...args: Args) => string;
    read: (...args: Args) => Value;
}): (...args: Args) => Value {
    const values = new Map<string, { value: Value }>();
    let seen: string | undefined;

    return (...args) => {
        const now = stamp();

        if (now !== seen || values.size >= KEPT) {
            values.clear();
            seen = now;
        }

        const name = key(...args);
        const held = values.get(name);

        if (held) {
            return held.value;
        }

        const value = read(...args);
        values.set(name, { value });
        return value;
    };
}

/**
 * The sources of the resident watch: what it read from the question store and the decision log stays until one of them
 * changes. The watch builds a snapshot for every roster change, and each one read the same answers again: 70 of the
 * 107 ms of CPU of a snapshot, 51,499 snapshots on 2026-12-29. A one-shot snapshot gains nothing from it.
 *
 * The snapshot only reads what a source returns (a test in `outbox.test.ts` gives it frozen rows).
 */
export function rememberedWidgetSources(sources: WidgetSources = realWidgetSources): WidgetSources {
    const questions = oncePerStep(() => questionStamp({ dbPath: toolDataDir("question", "qa.db") }));
    // The session to-dos of the log live in the work store.
    const decisions = () => `${stampOf(decisionFiles().file)}|${databaseStamp(workDbPath())}`;
    const { formHeads, answersOf, inboxData } = sources;

    return {
        ...sources,
        decisions: remembered({ stamp: decisions, key: () => "", read: sources.decisions }),
        forms: remembered({ stamp: questions, key: (session?: string) => session ?? "", read: sources.forms }),
        answers: remembered({ stamp: questions, key: (session?: string) => session ?? "", read: sources.answers }),
        ...(formHeads ? { formHeads: remembered({ stamp: questions, key: () => "", read: formHeads }) } : {}),
        ...(answersOf
            ? {
                  answersOf: remembered({
                      stamp: questions,
                      key: (sessions: string[], limit: number) => [limit, ...sessions].join("\n"),
                      read: answersOf,
                  }),
              }
            : {}),
        ...(inboxData ? { inboxData: rememberedInbox(questions, inboxData) } : {}),
    };
}

/**
 * `stamp` once for the reads of one synchronous step. The sixteen warm sessions asked for it one after another, and it
 * stats every day file of the answer log. A write between two reads of a step leaves the older stamp, so the next step
 * reads again.
 */
function oncePerStep(stamp: () => string): () => string {
    let held: string | undefined;

    return () => {
        if (held === undefined) {
            held = stamp();
            queueMicrotask(() => {
                held = undefined;
            });
        }

        return held;
    };
}

function stampOf(path: string): string {
    const identity = fileIdentity(path);
    return identity ? `${identity.ino}:${identity.size}:${identity.mtimeMs}:${identity.ctimeMs}` : "missing";
}

/** The inbox counts also move with the clock: an item goes stale. They hold until the oldest recent item does. */
function rememberedInbox(
    stamp: () => string,
    read: NonNullable<WidgetSources["inboxData"]>
): NonNullable<WidgetSources["inboxData"]> {
    let held: { stamp: string; window: WidgetInboxWindow; data: ReturnType<typeof read> } | undefined;

    return (window) => {
        const now = stamp();

        if (
            held?.stamp === now &&
            held.window.clearedAt === window.clearedAt &&
            held.window.staleBefore <= window.staleBefore &&
            window.staleBefore <= (held.data.countsHoldUntil ?? held.window.staleBefore)
        ) {
            return held.data;
        }

        const data = read(window);
        held = { stamp: now, window, data };
        return data;
    };
}
