import { execTool } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { parseJSON, SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import {
    attendanceCandidatesSchema,
    formatAttendanceCandidates,
} from "@genesiscz/utils/meetings/attendance-candidates";
import { isRosterControl } from "@genesiscz/utils/meetings/people";
import {
    type AttendanceTarget,
    AttendanceUnavailableError,
    type MeetingPlatform,
    type PlatformAttendance,
} from "@genesiscz/utils/meetings/platform";
import type { Presence } from "@genesiscz/utils/transcribe/speakers";
import { z } from "zod";
import { teamsObserver } from "./teams-observer";

const { log } = logger.scoped("meetings-teams");

/** A Teams call more than this far from the meeting's start is another occurrence of the meeting. */
const SAME_CALL_WITHIN_MS = 30 * 60_000;
const TEAMS_TIMEOUT_MS = 60_000;

/** The part of `tools ms-teams meetings attendance --json` this reads. */
const attendanceSchema = z.array(
    z.object({
        meeting: z.object({
            title: z.string().nullish(),
            startedAt: z.string().nullish(),
            endedAt: z.string().nullish(),
        }),
        observer: z.object({ joinedAt: z.string().nullish() }).optional(),
        attendance: z.array(
            z.object({
                name: z.string(),
                self: z.boolean().optional(),
                joinedAt: z.string().nullish(),
                leftAt: z.string().nullish(),
                joinedAtExact: z.boolean().optional(),
                leftAtExact: z.boolean().optional(),
            })
        ),
    })
);
type AttendanceCall = z.infer<typeof attendanceSchema>[number];

/** The call that started closest to the meeting, if one is close enough to be the same call. */
function closestCall(calls: AttendanceCall[], startMs: number): AttendanceCall | undefined {
    const timed = calls
        // A call still running has no "call ended" message, so no startedAt: the observer's join stands in for it.
        .map((call) => ({
            call,
            gap: Math.abs(Date.parse(call.meeting.startedAt ?? call.observer?.joinedAt ?? "") - startMs),
        }))
        .filter((entry) => Number.isFinite(entry.gap))
        .sort((a, b) => a.gap - b.gap);

    return timed[0] && timed[0].gap <= SAME_CALL_WITHIN_MS ? timed[0].call : undefined;
}

/**
 * Teams attendance from `tools ms-teams meetings attendance --json` output, on the transcript clock: second 0 is the
 * meeting's `start` (checked 2026-11-02 for Wispr Flow: every confirmed goodbye fell within 4 s of a Teams leave time).
 */
export function teamsAttendanceFromJson(
    raw: string,
    target: AttendanceTarget,
    from: string
): PlatformAttendance | null {
    const calls = attendanceSchema.parse(SafeJSON.parse(raw, { strict: true }));
    const startMs = Date.parse(target.start);
    const call = closestCall(calls, startMs);

    if (!call) {
        log.info({ from, calls: calls.length, start: target.start }, "no Teams call within 30 minutes");
        return null;
    }

    // The call-ended message lists who took part without join or leave times: they count as present for the whole
    // call, which still names the candidates (rule E2) and who was there at all (rule RA).
    const callFrom = Date.parse(call.meeting.startedAt ?? "");
    const callTo = Date.parse(call.meeting.endedAt ?? "");
    let untimed = 0;
    // A bot that took part (a recorder) would count as one more person in "a call of two people".
    const people = call.attendance.filter((person) => !isRosterControl(person.name));
    const presence: Presence[] = people.flatMap((person) => {
        const joinedAt = Date.parse(person.joinedAt ?? "");
        const leftAt = Date.parse(person.leftAt ?? "");
        const joined = Number.isFinite(joinedAt) ? joinedAt : callFrom;
        const left = Number.isFinite(leftAt) ? leftAt : Number.isFinite(joinedAt) ? Number.NaN : callTo;

        if (!Number.isFinite(joined)) {
            return [];
        }

        untimed += Number.isFinite(joinedAt) ? 0 : 1;

        return [
            {
                name: person.name,
                ...(person.self ? { self: true } : {}),
                ...(person.joinedAtExact !== undefined ? { joinedAtExact: person.joinedAtExact } : {}),
                ...(person.leftAtExact !== undefined ? { leftAtExact: person.leftAtExact } : {}),
                fromSec: (joined - startMs) / 1000,
                toSec: Number.isFinite(left) ? (left - startMs) / 1000 : Number.POSITIVE_INFINITY,
            },
        ];
    });
    const title = call.meeting.title ?? "untitled";
    const listed = people.length;

    if (listed === 0) {
        return { presence, note: `attendance: Teams keeps no participant list for "${title}"` };
    }

    const missing = listed - presence.length;
    const notes = [
        untimed > 0 ? `${untimed} without join or leave times, counted present for the whole call` : "",
        missing > 0 ? `${missing} left out: neither they nor the call have a start time` : "",
    ].filter(Boolean);

    return {
        presence,
        note: `attendance: ${presence.length} people from ${from} ("${title}")${notes.length ? `; ${notes.join("; ")}` : ""}`,
    };
}

/** Whether a text is `tools ms-teams meetings attendance --json` output. */
function readsTeamsAttendance(raw: string): boolean {
    try {
        return attendanceSchema.safeParse(SafeJSON.parse(raw, { strict: true })).success;
    } catch {
        return false;
    }
}

/** The flag that takes a known chat id, by the command that asked: each command has its own. */
export const TEAMS_CHAT_ID_HINT =
    "With a known chat id: attendance <meeting> --from teams --id <threadId>, or suggest <meeting> --attendance teams --attendance-id <threadId>.";

/** A sync reads the whole Teams store: 8 s measured on 458 conversations (2026-11-25). */
const TEAMS_SYNC_TIMEOUT_MS = 120_000;

/**
 * Whether the answer looks like a cache older than the call: no chat matches the title, or the matching chat has no
 * call near the meeting. Several matching chats are a choice for the user, not a stale cache.
 */
export function teamsCacheLacksCall(
    result: { success: boolean; stdout: string },
    attendance: PlatformAttendance | null
): boolean {
    if (result.success) {
        return attendance === null;
    }

    const resolution = attendanceCandidatesSchema.safeParse(parseJSON(result.stdout));

    return resolution.success && resolution.data.status === "none";
}

async function readTeams(args: string[], timeout = TEAMS_TIMEOUT_MS) {
    try {
        return await execTool(args, { timeout });
    } catch (cause) {
        throw new AttendanceUnavailableError("Teams attendance reader failed", { cause });
    }
}

export const teamsPlatform: MeetingPlatform = {
    id: "teams",
    label: "Microsoft Teams",
    capabilities: { attendance: "per-person", speaking: true },
    sourceNames: ["teams"],
    observer: teamsObserver,

    attendanceSelection: "id",

    async attendance(target, selection) {
        // Another tool, with its own data and its own privacy identity, so it runs as its own process.
        const read = async (args: string[]) => {
            const result = await readTeams(["ms-teams", "meetings", "attendance", ...args, "--json"]);
            log.debug({ title: target.title, exitCode: result.exitCode }, "ms-teams attendance");

            return {
                args,
                result,
                attendance: result.success
                    ? teamsAttendanceFromJson(result.stdout, target, toolCommand("ms-teams"))
                    : null,
            };
        };
        const find = async () => {
            const named = await read(selection ? ["--id", selection.id] : [target.title]);

            if (selection || !teamsCacheLacksCall(named.result, named.attendance)) {
                return named;
            }

            // A recording is often titled after nothing: the one call that started when it did is its call.
            const timed = await read(["--at", target.start]);

            if (timed.attendance) {
                const note = `${timed.attendance.note}, found by the start time of the call, not by the title`;
                return { ...timed, attendance: { ...timed.attendance, note } };
            }

            // Several calls at that time are a choice for the user; no call leaves the answer of the title.
            const several = attendanceCandidatesSchema.safeParse(parseJSON(timed.result.stdout)).data;
            return several?.status === "ambiguous" ? timed : named;
        };
        let { args, result, attendance } = await find();
        let synced = "";

        // The Teams cache is as old as its last sync: a call that ended minutes ago has no chat in it yet, or its
        // chat has no call near the meeting. One sync, one retry, and the answer says that it happened.
        if (teamsCacheLacksCall(result, attendance)) {
            const sync = await readTeams(["ms-teams", "sync"], TEAMS_SYNC_TIMEOUT_MS);
            log.debug({ title: target.title, exitCode: sync.exitCode }, "ms-teams sync before an attendance retry");
            synced = sync.success
                ? `after one ${toolCommand("ms-teams", "sync")} of a Teams cache that did not hold the call`
                : `${toolCommand("ms-teams", "sync")} failed (exit ${sync.exitCode}), so the Teams cache may be older than the call`;

            if (sync.success) {
                ({ args, result, attendance } = await find());
            }
        }

        if (!result.success) {
            const resolution = attendanceCandidatesSchema.safeParse(parseJSON(result.stdout));
            const reason = resolution.success
                ? `${formatAttendanceCandidates(resolution.data.candidates.slice(0, 3))}\n${TEAMS_CHAT_ID_HINT}`
                : result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`;
            throw new AttendanceUnavailableError(
                `${toolCommand("ms-teams", "meetings", "attendance", ...args)} failed${synced ? ` ${synced}` : ""}: ${reason}`
            );
        }

        if (!attendance && synced) {
            throw new AttendanceUnavailableError(`Microsoft Teams: no call near ${target.start} (${synced}).`);
        }

        return attendance && synced ? { ...attendance, note: `${attendance.note}, ${synced}` } : attendance;
    },

    attendanceFile: {
        format: `${toolCommand("ms-teams", "meetings", "attendance", "--json")} output`,
        reads: readsTeamsAttendance,
        attendance: teamsAttendanceFromJson,
    },
};
