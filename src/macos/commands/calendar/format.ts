import { type CalendarEventInfo, DEFAULT_EVENT_WINDOW_DAYS } from "@genesiscz/utils/macos/apple-calendar";
import { formatTable } from "@genesiscz/utils/table";
import { Option } from "commander";

export function formatDateTime(iso: string): string {
    const d = new Date(iso);

    if (Number.isNaN(d.getTime())) {
        return "";
    }

    return d.toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
    });
}

export const FROM_OPTION_HELP = "Start date (e.g. 2026-04-01); default: now";
export const TO_OPTION_HELP = `End date (e.g. 2026-04-30); default: ${DEFAULT_EVENT_WINDOW_DAYS} days after --from`;

/** The sentence `list` and `search` close their help with: a past event is only found with --from. */
export const RANGE_HELP = `Without --from and --to, events are read from now to ${DEFAULT_EVENT_WINDOW_DAYS} days later, so an event that already happened is not found. Pass --from for it.`;

/** A day and a minute in local time, `2026-12-02 19:35`: the range a search read, in words a user can paste into --from. */
function formatMinute(date: Date): string {
    const pad = (value: number): string => String(value).padStart(2, "0");

    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** What an empty result says, so "nothing" never reads as "nothing exists": the range that was read, and how to widen it. */
export function emptyRangeMessage({ what, range }: { what: string; range: { from: Date; to: Date } }): string {
    return `${what} between ${formatMinute(range.from)} and ${formatMinute(range.to)}. ${RANGE_HELP}`;
}

export function normalizeEndOfDay(date: Date): Date {
    if (date.getHours() === 0 && date.getMinutes() === 0 && date.getSeconds() === 0) {
        return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999);
    }

    return date;
}

export function createAlertOption(): Option {
    return new Option("--alert <minutes>", "Alert before event in minutes (repeatable)")
        .argParser((value: string, previous: number[]) => {
            const mins = Number(value);

            if (!Number.isInteger(mins)) {
                throw new Error(`Invalid alert value: ${value}`);
            }

            return [...(previous ?? []), mins];
        })
        .default([]);
}

export function formatEventsTable(events: CalendarEventInfo[]): string {
    const rows = events.map((e) => [
        e.title,
        e.is_all_day ? "All day" : formatDateTime(e.start_date),
        e.is_all_day ? "" : formatDateTime(e.end_date),
        e.calendar_title,
        e.location ?? "",
    ]);

    return formatTable(rows, ["Title", "Start", "End", "Calendar", "Location"]);
}
