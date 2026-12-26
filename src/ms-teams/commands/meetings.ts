import { buildMeetingAttendance, meetingCallsNear } from "@app/ms-teams/lib/attendance";
import { openCache } from "@app/ms-teams/lib/cache";
import { readCallLogEvents } from "@app/ms-teams/lib/call-log";
import { printConversations } from "@app/ms-teams/lib/display";
import { liveWebLogRoot } from "@app/ms-teams/lib/paths";
import { mergeShowQuery, parseShowQuery } from "@app/ms-teams/lib/query";
import { resolveConversation } from "@app/ms-teams/lib/resolve-chat";
import type { TeamsCache } from "@app/ms-teams/lib/store";
import type { AttendanceRow, MeetingAttendance } from "@app/ms-teams/lib/types";
import { endWithOutcome } from "@genesiscz/utils/cli/failures/watch";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { out } from "@genesiscz/utils/logger";
import { type AttendanceCandidates, formatAttendanceCandidates } from "@genesiscz/utils/meetings/attendance-candidates";
import { createBoxTable, renderCliHeader, truncateDisplay } from "@genesiscz/utils/table";
import type { Command } from "commander";

interface AttendanceOptions {
    id?: string;
    call?: string;
    at?: string;
    within?: string;
    json?: boolean;
}

const DEFAULT_WITHIN_MINUTES = 10;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/** The time `--at` asks about, or nothing without it. A title, an id or a call names the meeting another way. */
function callTime(query: string[], opts: AttendanceOptions): { atMs: number; withinMs: number } | undefined {
    if (opts.at === undefined) {
        if (opts.within !== undefined) {
            throw new Error("--within needs --at <ISO time>.");
        }

        return undefined;
    }

    if (query.join("").trim() || opts.id || opts.call) {
        throw new Error("--at finds the call by its start time: leave out the title, --id and --call.");
    }

    const atMs = ISO_TIME.test(opts.at) ? Date.parse(opts.at) : Number.NaN;

    if (!Number.isFinite(atMs)) {
        throw new Error(`Invalid --at ${opts.at}. Use an ISO time, for example 2026-03-02T10:00:00Z.`);
    }

    const minutes = opts.within === undefined ? DEFAULT_WITHIN_MINUTES : Number(opts.within);

    if (!Number.isFinite(minutes) || minutes <= 0) {
        throw new Error(`Invalid --within ${opts.within}. Use a number of minutes above 0.`);
    }

    return { atMs, withinMs: minutes * 60_000 };
}

/** Exactly one call near the time is the answer; several are a choice, each with the command that picks it. */
function printAttendanceNear(cache: TeamsCache, near: { atMs: number; withinMs: number }, json?: boolean): void {
    const calls = meetingCallsNear({ cache, liveEvents: readCallLogEvents(liveWebLogRoot()), ...near });
    const [only, second] = calls;

    if (only && !second) {
        if (json) {
            out.result([only]);
        } else {
            printAttendance(only);
        }

        return;
    }

    const candidates = calls.map(({ meeting, observer }) => {
        const startedAt = meeting.startedAt ?? observer.joinedAt;
        return {
            id: meeting.id,
            title: meeting.title,
            lastCallAt: startedAt === null ? null : new Date(startedAt).toISOString(),
            participantCount: cache.getConversation(meeting.id)?.memberCount ?? 0,
            command: toolCommand("ms-teams", "meetings", "attendance", "--id", meeting.id, "--call", meeting.callId),
        };
    });
    printCandidates({ status: candidates.length ? "ambiguous" : "none", candidates }, json);
}

function printCandidates(response: AttendanceCandidates, json?: boolean): void {
    if (json) {
        out.result(response);
    } else {
        out.println(formatAttendanceCandidates(response.candidates));

        if (!response.candidates.length) {
            out.println(toolCommand("ms-teams", "meetings", "list"));
        }
    }

    endWithOutcome(1);
}

export function registerMeetingsCommand(program: Command): void {
    const meetings = program
        .command("meetings")
        .description("List cached meeting chats, or show who joined and left a meeting call")
        .option("--with <name>", "Filter by participant")
        .option("--json", "Machine-readable JSON")
        .action((opts: { with?: string; json?: boolean }) => listMeetings(opts));

    meetings
        .command("list")
        .description("List cached meeting chats")
        .option("--with <name>", "Filter by participant")
        .option("--json", "Machine-readable JSON")
        .action((_opts: unknown, command: Command) => listMeetings(command.optsWithGlobals()));

    meetings
        .command("attendance [query...]")
        .description("Who was in each call of a meeting chat, with join and leave times")
        .option("--id <threadId>", "Exact conversation id")
        .option("--call <callId>", "Only this call of the meeting chat")
        .option("--at <time>", "Without a title: the call that started near this ISO time")
        .option(
            "--within <minutes>",
            `With --at: how far from it the call may start (default ${DEFAULT_WITHIN_MINUTES})`
        )
        .option("--json", "Machine-readable JSON")
        .action((queryParts: string[], _opts: unknown, command: Command) => {
            const opts: AttendanceOptions = command.optsWithGlobals();
            const near = callTime(queryParts ?? [], opts);
            const cache = openCache();

            try {
                if (near) {
                    printAttendanceNear(cache, near, opts.json);
                    return;
                }

                const query = mergeShowQuery(parseShowQuery((queryParts ?? []).join(" ")), { id: opts.id });
                const resolved = resolveConversation(cache, { ...query, allMatches: true });

                if (resolved.status !== "exact") {
                    const rows = cache.attendanceCandidates(resolved.matches.map((chat) => chat.id));
                    const response: AttendanceCandidates = {
                        status: rows.length ? resolved.status : "none",
                        candidates: rows.map(({ lastCallMs, ...chat }) => ({
                            ...chat,
                            lastCallAt: lastCallMs === null ? null : new Date(lastCallMs).toISOString(),
                            command: toolCommand(
                                "ms-teams",
                                "meetings",
                                "attendance",
                                "--id",
                                chat.id,
                                ...(opts.call ? ["--call", opts.call] : [])
                            ),
                        })),
                    };
                    printCandidates(response, opts.json);
                    return;
                }

                const records = buildMeetingAttendance({
                    cache,
                    conversation: resolved.conversation,
                    liveEvents: readCallLogEvents(liveWebLogRoot()),
                    callId: opts.call,
                });

                if (opts.json) {
                    out.result(records);
                    return;
                }

                if (records.length === 0) {
                    out.println("No calls found for that meeting chat in the Teams cache or the web-client log.");
                    return;
                }

                for (const record of records) {
                    printAttendance(record);
                }
            } finally {
                cache.close();
            }
        });
}

function listMeetings(opts: { with?: string; json?: boolean }): void {
    const cache = openCache();

    try {
        const rows = cache.listConversations({ type: "meeting", withName: opts.with, limit: 100 });

        if (opts.json) {
            out.result(rows);
            return;
        }

        printConversations(rows);
    } finally {
        cache.close();
    }
}

function printAttendance(record: MeetingAttendance): void {
    const { meeting } = record;
    const span = `${clock(meeting.startedAt)} to ${clock(meeting.endedAt)}`;
    renderCliHeader(meeting.title, span);
    out.println(`call ${meeting.callId} · organizer ${meeting.organizer ?? "—"}`);
    const table = createBoxTable(["NAME", "EMAIL", "JOINED", "LEFT", "SOURCE"]);

    for (const row of record.attendance) {
        table.push([
            truncateDisplay(row.self ? `${row.name} (you)` : row.name, 34),
            truncateDisplay(row.email ?? "—", 30),
            joinedCell(row),
            leftCell(row),
            row.source.replace("ms-teams:", ""),
        ]);
    }

    out.println(table.toString());
    out.println("<HH:MM:SS = already in when you joined; >HH:MM:SS = still in when you left.");
}

function joinedCell(row: AttendanceRow): string {
    return row.joinedAt === null ? "—" : `${row.joinedAtExact ? "" : "<"}${clock(row.joinedAt).slice(11)}`;
}

function leftCell(row: AttendanceRow): string {
    return row.leftAt === null ? "—" : `${row.leftAtExact ? "" : ">"}${clock(row.leftAt).slice(11)}`;
}

function clock(iso: string | null): string {
    return iso === null ? "—" : formatLocalDateTimeStamp(iso);
}
