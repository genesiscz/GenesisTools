/**
 * Snooze (w_5ijkz4x5): a wait on "me" with an `until`, and a date trigger that clears the wait on that day. The lists
 * compare `until` with the local minute, so a snoozed item comes back on its day even when no daemon task fires the
 * trigger; READY waits for the trigger, because the wait is still there until it fires.
 */
import { formatLocalDate } from "@genesiscz/utils/date";

/** Whom a snooze waits for: the one who put the item away. */
export const SNOOZE_WHO = "me";

/** `--until`: a local day, or a local day and time. */
const UNTIL_SHAPE = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2}))?$/;

/** A real calendar day YYYY-MM-DD (2027-02-30 is none). Plan days and sprint days use it too. */
export function isCalendarDay(value: string): boolean {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);

    if (match === null) {
        return false;
    }

    const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function isSnoozeUntil(value: string): boolean {
    const match = UNTIL_SHAPE.exec(value);

    if (match === null || !isCalendarDay(match[1])) {
        return false;
    }

    return match[2] === undefined || (Number(match[2]) < 24 && Number(match[3]) < 60);
}

/** The local minute "YYYY-MM-DDTHH:mm" of a moment: the form an `until` compares with as text. */
export function localMinute(at: Date): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${formatLocalDate(at)}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}
