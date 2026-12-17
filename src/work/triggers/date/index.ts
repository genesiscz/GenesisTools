/** The date trigger kind: a day (local midnight) or a local day and time is reached. It reads no network. */
import type { TriggerKind } from "@genesiscz/utils/work/triggers/types";

const DATE_SHAPE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/;

/**
 * The local moment of "YYYY-MM-DD" (its first moment: midnight, or 01:00 where a clock change skips midnight) or
 * "YYYY-MM-DDTHH:mm"; null for a day or a time that does not exist.
 */
export function dateMoment(input: string): Date | null {
    const match = DATE_SHAPE.exec(input.trim());

    if (match === null) {
        return null;
    }

    const [year, month, day, hour, minute] = match.slice(1).map((part) => Number(part ?? 0));
    const moment = new Date(year, month - 1, day, hour, minute);
    const sameDay = moment.getFullYear() === year && moment.getMonth() === month - 1 && moment.getDate() === day;
    const same = sameDay && (match[4] === undefined || (moment.getHours() === hour && moment.getMinutes() === minute));
    return same ? moment : null;
}

export const dateKind: TriggerKind = {
    id: "date",
    label: "Date",
    events: [{ id: "reached", label: "is reached" }],
    network: false,
    accepts: (input) => DATE_SHAPE.test(input.trim()),
    async normalize(input) {
        const trimmed = input.trim();
        return dateMoment(trimmed) === null
            ? { ok: false, error: `${input} is not a day: give YYYY-MM-DD or YYYY-MM-DDTHH:mm (local time).` }
            : { ok: true, target: trimmed, label: trimmed.replace("T", " ") };
    },
    async observe(def, _previous, { now }) {
        const moment = dateMoment(def.target);

        if (moment === null) {
            return { ok: false, error: `${def.target} is not a day`, retryable: false };
        }

        return now.getTime() >= moment.getTime()
            ? {
                  ok: true,
                  snapshot: "reached",
                  fired: { event: "reached", text: `${def.target.replace("T", " ")} was reached` },
              }
            : { ok: true, snapshot: "waiting", fired: null };
    },
};
