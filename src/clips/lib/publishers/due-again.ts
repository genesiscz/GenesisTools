import { LATE_MS } from "./late";
import type { PostRecord } from "./post-record";
import { reachOf } from "./reach";

/**
 * What the clock does with a due post after a try that put nothing at the site. Two cases. The try could not start, so
 * the record is still "planned". Or it failed before the first byte for a reason that passes, such as no network or a
 * fault of the site: posting.ts has saved "failed" before the catch sees the error.
 * The record has no key for the kind of an error, so only the catch can tell the second case.
 * For "again" the catch saves backToPlanned(), and the task tries again each minute. For "late" it saves "late", as today.
 */
export function afterFailedTry(
    record: Pick<PostRecord, "state" | "plan" | "remote" | "reach" | "publisher">,
    now: number,
    /** The same try can work a minute later. */
    isPassing: boolean
): "again" | "late" | "leave" {
    const couldNotStart = record.state === "planned";
    const cutOnTheWay = record.state === "failed" && isPassing && reachOf(record) === "nothing";

    if (!record.plan?.at || !(couldNotStart || cutOnTheWay)) {
        return "leave";
    }

    return now - Date.parse(record.plan.at) <= LATE_MS ? "again" : "late";
}

/** The record that the catch saves for "again": planned as it was, with the reason of the last try. So the file says what is true. */
export function backToPlanned(record: PostRecord, why: string): PostRecord {
    return { ...record, state: "planned", message: why, afterwards: [], remote: null };
}
