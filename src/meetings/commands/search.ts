import { ui } from "@genesiscz/utils/cli/ui";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import { localTime } from "@genesiscz/utils/transcribe/render";
import type { Command } from "commander";
import { type MeetingSearchResult, SEARCH_LIMIT } from "../lib/search-schema";
import { withMeetingsClient } from "../lib/service/client";
import { fail } from "../lib/shared";

interface SearchOptions {
    project?: string;
    person?: string;
    since?: string;
    until?: string;
    limit?: string;
    copies?: boolean;
    json?: boolean;
}

function print(result: MeetingSearchResult): void {
    const rows: string[] = [];
    let meeting: string | undefined;

    for (const hit of result.hits) {
        if (hit.meeting !== meeting) {
            meeting = hit.meeting;
            const project = hit.project ? ` (${hit.project})` : "";
            rows.push(...(rows.length ? [""] : []), `${localTime(hit.start)}  ${hit.title}${project}  ${hit.meeting}`);
        }

        rows.push(`  ${hit.at ?? "--:--"}  ${hit.speaker}: ${hit.text}`);

        if (hit.play) {
            rows.push(`         ${hit.play}`);
        }
    }

    if (rows.length) {
        // Per row: a title or a line cannot break out of its own row, and the breaks between the rows stay.
        out.println(rows.map(escapeTerminalControls).join("\n"));
    }

    const more = result.total > result.hits.length ? `, the newest ${result.hits.length} shown (--limit for more)` : "";
    const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
    const copies = result.skippedCopies
        ? `; ${counted(result.skippedCopies, "copy", "copies")} left out (--copies)`
        : "";
    ui.dim(
        `${counted(result.total, "line", "lines")} in ${counted(result.searched, "meeting", "meetings")} searched${more}${copies}`
    );

    for (const { meeting: id, reason } of result.unreadable) {
        ui.warn(`${id} was not searched: ${reason}`);
    }
}

async function search(words: string[], opts: SearchOptions): Promise<void> {
    const limit = opts.limit === undefined ? undefined : Number(opts.limit);

    if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) {
        fail(`--limit ${opts.limit} is not a count of lines (try 20).`);
        return;
    }

    const { json, limit: _limit, ...filters } = opts;

    try {
        const result = await withMeetingsClient((client) =>
            client.call("meetings.search", { words, ...filters, ...(limit === undefined ? {} : { limit }) })
        );

        if (json) {
            out.result(SafeJSON.stringify(result, null, 2));
        } else {
            print(result);
        }
    } catch (error) {
        fail(error);
    }
}

export function registerSearchCommand(program: Command): void {
    program
        .command("search")
        .argument(
            "<words...>",
            "words that one line must hold, in any order; quote a phrase. Case and accents do not count"
        )
        .description("Find what was said, in every meeting's transcript with names and terms corrected")
        .option("--project <name>", "only this project's meetings")
        .option("--person <name>", "only the lines this person says (a name or a part of it)")
        .option("--since <date>", "meetings from this date (YYYY-MM-DD or an ISO time)")
        .option("--until <date>", "meetings up to this date, the whole day")
        .option("--limit <n>", `lines to show, newest meetings first (default ${SEARCH_LIMIT})`)
        .option("--copies", "also search duplicates of a meeting")
        .option("--json", "print the typed result")
        .action(search);
}
