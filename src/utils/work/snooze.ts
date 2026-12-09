/**
 * Snooze (w_5ijkz4x5): a wait on "me" with an `until`, and a date trigger that clears the wait on that day. The lists
 * compare `until` with the local minute, so a snoozed item comes back on its day even when no daemon task fires the
 * trigger; READY waits for the trigger, because the wait is still there until it fires.
 */
import { formatLocalDate } from "@genesiscz/utils/date";

/** Whom a snooze waits for: the one who put the item away. */
export const SNOOZE_WHO = "me";

/** `--until`: a local day, or a local day and time. */
const UNTIL_SHAPE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/;

export function isSnoozeUntil(value: string): boolean {
    return UNTIL_SHAPE.test(value);
}

/** The local minute "YYYY-MM-DDTHH:mm" of a moment: the form an `until` compares with as text. */
export function localMinute(at: Date): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${formatLocalDate(at)}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** True while `until` is ahead of the local minute `now`; "2026-12-15" ends at local midnight of that day. */
export function snoozedAt(until: string | undefined, now: string): boolean {
    return until !== undefined && until > now;
}
