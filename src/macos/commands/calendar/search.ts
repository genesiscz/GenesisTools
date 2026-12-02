import { parseDate } from "@genesiscz/utils/date";
import { out } from "@genesiscz/utils/logger";
import { eventRange, MacCalendar } from "@genesiscz/utils/macos/apple-calendar";
import type { Command } from "commander";
import {
    emptyRangeMessage,
    FROM_OPTION_HELP,
    formatEventsTable,
    normalizeEndOfDay,
    RANGE_HELP,
    TO_OPTION_HELP,
} from "./format";

interface SearchOptions {
    calendar?: string;
    from?: string;
    to?: string;
}

export function registerSearchCommand(program: Command): void {
    program
        .command("search <query>")
        .description("Search calendar events by title, notes, or location")
        .option("--calendar <name>", "Filter by calendar name")
        .option("--from <date>", FROM_OPTION_HELP)
        .option("--to <date>", TO_OPTION_HELP)
        .addHelpText("after", `\n${RANGE_HELP}`)
        .action(async (query: string, options: SearchOptions) => {
            try {
                const range = eventRange({
                    from: options.from ? parseDate(options.from) : undefined,
                    to: options.to ? normalizeEndOfDay(parseDate(options.to)) : undefined,
                });

                const events = await MacCalendar.searchEvents(query, { calendarName: options.calendar, ...range });

                if (events.length === 0) {
                    out.println(emptyRangeMessage({ what: `No events found matching "${query}"`, range }));
                    return;
                }

                out.println(formatEventsTable(events));
            } catch (error) {
                out.error(error instanceof Error ? error.message : String(error));
                process.exit(1);
            }
        });
}
