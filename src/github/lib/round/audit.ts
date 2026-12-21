/** Does every open review thread end with our reply? The check before anybody says "every thread is answered". */
import { DEFERRAL_MARK } from "./reply-file";
import { endsWithOurReply, type PullThreads, type RoundThread } from "./threads";

export interface AuditResult {
    total: number;
    open: number;
    answered: number;
    unanswered: RoundThread[];
    /** Open threads whose last comment is our deferral: the work waits, so the thread does too. */
    deferred: number;
}

export function auditThreads({ threads, viewer }: PullThreads): AuditResult {
    const all = [...threads.values()];
    const open = all.filter((thread) => !thread.isResolved);
    const answered = open.filter((thread) => endsWithOurReply(thread, viewer));

    return {
        total: all.length,
        open: open.length,
        answered: answered.length,
        unanswered: open.filter((thread) => !answered.includes(thread)),
        deferred: answered.filter((thread) => thread.replies.at(-1)?.body.includes(DEFERRAL_MARK)).length,
    };
}
