/** Tells what is due, once: the key of a telling is a row in the store before anything goes out. */
import type { Database } from "bun:sqlite";
import { formatLocalDate, formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { errorMessage } from "@genesiscz/utils/error-message";
import { workWeekCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import { logger } from "@genesiscz/utils/logger";
import { escapeMarkdown } from "@genesiscz/utils/markdown/escape";
import { DEFAULT_WEEK_SETTINGS } from "../week/shapes";
import { type NextMeeting, type RoutineList, readLists } from "./reads";
import type { Routine, RoutinesRunResult, RoutineTarget } from "./shapes";

const log = logger.child({ component: "work:routines" });

/** After this a missed time is not told late: a Mac that slept until noon tells no morning list. */
export const GRACE_MINUTES = 90;
/** A list longer than this ends with "and N more". */
const LINES = 8;
/** How far ahead a telling by hand looks for a meeting. */
const HAND_MINUTES = 24 * 60;

export interface Told {
    title: string;
    /** For the inbox and a note: every item is a link. */
    markdown: string;
    /** For a banner, a phone, a chat and a voice. */
    plain: string;
}

/** A row for each target, so a new one fails the build until it can arrive. A throw means that it did not arrive. */
export type DeliveryTable = Readonly<Record<RoutineTarget, (told: Told) => Promise<void>>>;

export type MeetingsRead =
    | { ok: true; meetings: readonly NextMeeting[] }
    | { ok: false; reason: string; fix: string | null };

export interface RoutineDeps {
    db: Database;
    now: Date;
    routines: Readonly<Record<string, Routine>>;
    deliver: DeliveryTable;
    /** The meetings that start in this range, the first one first. */
    meetings(from: Date, to: Date): Promise<MeetingsRead>;
    /** The page of an item, or null where no page can open. */
    link(ref: string): string | null;
    /** A page of the work web, or null while it cannot open. */
    page?(name: "week"): Promise<string | null>;
    /** The working days of `machine.week`; the default ones when absent. */
    weekDays?: readonly number[];
}

type Report = RoutinesRunResult["reports"][number];

interface Due {
    id: string;
    routine: Routine;
    key: string;
    meeting: NextMeeting | null;
}

export function clockKey(id: string, when: Routine["when"], now: Date): string | null {
    if (when.kind !== "clock") {
        return null;
    }

    const [hours = 0, minutes = 0] = when.at.split(":").map(Number);
    const planned = new Date(now);
    planned.setHours(hours, minutes, 0, 0);

    // The last planned moment: a time late in the day is still due just after midnight, on the day it was planned.
    if (planned > now) {
        planned.setDate(planned.getDate() - 1);
    }

    const late = (now.getTime() - planned.getTime()) / 60_000;
    const onDay = when.days?.includes(planned.getDay() || 7) ?? true;
    return onDay && late < GRACE_MINUTES ? `${id}:${formatLocalDate(planned)}` : null;
}

const minutesUntil = (meeting: NextMeeting, now: Date) => (meeting.start.getTime() - now.getTime()) / 60_000;

/** Asked only for a telling that names the week, so no other one waits for the web. */
async function weekPage(lists: readonly RoutineList[], deps: RoutineDeps): Promise<string | null> {
    const named = lists.some(({ page, lines }) => page === "week" && lines.length > 0);
    return named ? ((await deps.page?.("week")) ?? null) : null;
}

export function textOf(
    label: string,
    lists: readonly RoutineList[],
    meeting: NextMeeting | null,
    link: RoutineDeps["link"],
    weekPage: string | null
): Told {
    const full = lists.filter(({ lines }) => lines.length > 0);
    const at = meeting === null ? null : formatLocalDateTimeStamp(meeting.start, { seconds: false }).slice(-5);
    const title = meeting === null ? label : `${label}: ${meeting.title}, ${at}`;
    const rest = (lines: readonly unknown[]) => (lines.length > LINES ? [`and ${lines.length - LINES} more`] : []);

    const markdown = full.map(({ heading, lines, advice }) =>
        [
            `**${heading}** (${lines.length})`,
            ...(advice === undefined ? [] : [advice]),
            "",
            ...lines.slice(0, LINES).map(({ ref, title, project, note }) => {
                const page = link(ref);
                // A title can come from outside, so it is text here and never markup.
                const name = escapeMarkdown(title);
                const facts = [project, ...(note === null ? [] : [note])].map(escapeMarkdown).join(", ");
                return `- ${page === null ? name : `[${name}](${page})`} (${facts})`;
            }),
            ...rest(lines).map((more) => `- ${more}`),
        ].join("\n")
    );
    const plain = full.map(({ heading, lines, advice }) =>
        [
            `${heading} (${lines.length}):`,
            ...(advice === undefined ? [] : [advice]),
            ...lines.slice(0, LINES).map(({ title, note }) => `• ${title}${note === null ? "" : ` (${note})`}`),
            ...rest(lines),
        ].join("\n")
    );
    const join = meeting?.link ?? null;
    // A link to a page that cannot open leads nowhere, so the command stands there instead.
    const planner = weekPage === null ? `Plan the week: \`${workWeekCommand()}\`` : `[Open the week plan](${weekPage})`;
    const planned = full.some((list) => list.page === "week");

    return {
        title,
        markdown: [
            ...(join === null ? [] : [`[Join the meeting](${join})`]),
            ...markdown,
            ...(planned ? [planner] : []),
        ].join("\n\n"),
        plain: plain.join("\n\n"),
    };
}

/** What this pass tells, and what it cannot tell because the calendar does not answer. */
async function due(
    deps: RoutineDeps,
    only: string | null
): Promise<{ due: Due[]; blocked: Report[]; calendarAnswered: boolean }> {
    const { now } = deps;
    const chosen = Object.entries(deps.routines).filter(([id, { enabled }]) => (only === null ? enabled : id === only));
    const reach = Math.max(
        0,
        ...chosen.map(([, { when }]) => (when.kind === "clock" ? 0 : only === null ? when.minutesBefore : HAND_MINUTES))
    );
    const read: MeetingsRead =
        reach === 0 ? { ok: true, meetings: [] } : await deps.meetings(now, new Date(now.getTime() + reach * 60_000));
    const byHand = (id: string) => `${id}:hand:${now.toISOString()}`;
    const found: Due[] = [];
    const blocked: Report[] = [];

    for (const [id, routine] of chosen) {
        const { when } = routine;

        if (when.kind === "clock") {
            const key = only === null ? clockKey(id, when, now) : byHand(id);

            if (key !== null) {
                found.push({ id, routine, key, meeting: null });
            }
        } else if (!read.ok) {
            blocked.push({
                routine: id,
                outcome: "blocked",
                to: [],
                problem: read.reason,
                fix: read.fix,
                text: null,
            });
        } else {
            const near = read.meetings.filter((meeting) => {
                const left = minutesUntil(meeting, now);
                return left > 0 && (only !== null || left <= when.minutesBefore);
            });

            for (const meeting of only === null ? near : near.slice(0, 1)) {
                const key = only === null ? `${id}:${meeting.id}:${meeting.start.toISOString()}` : byHand(id);
                found.push({ id, routine, key, meeting });
            }
        }
    }

    return { due: found, blocked, calendarAnswered: reach > 0 && read.ok };
}

async function tell(deps: RoutineDeps, { id, routine, key, meeting }: Due, dryRun: boolean): Promise<Report | null> {
    const { db, now } = deps;
    const end = (outcome: Report["outcome"], problem: string | null) =>
        db.run("UPDATE routine_runs SET outcome = ?, problem = ? WHERE key = ?", [outcome, problem, key]);

    if (dryRun) {
        if (db.query("SELECT 1 FROM routine_runs WHERE key = ?").get(key) !== null) {
            return null;
        }
    } else {
        const claimed = db.run(
            "INSERT OR IGNORE INTO routine_runs (key, routine, ts, outcome) VALUES (?, ?, ?, 'telling')",
            [key, id, now.toISOString()]
        );

        // Told already, or another process tells it at this moment.
        if (claimed.changes === 0) {
            return null;
        }
    }

    const lists = readLists(routine.reads, {
        db,
        now,
        meeting,
        weekDays: deps.weekDays ?? DEFAULT_WEEK_SETTINGS.days,
    });
    const blank = { routine: id, to: [], problem: null, fix: null, text: null };

    if (lists.every(({ lines }) => lines.length === 0)) {
        if (!dryRun) {
            end("nothing-to-tell", null);
        }

        return { ...blank, outcome: "nothing-to-tell" };
    }

    const told = textOf(routine.label, lists, meeting, deps.link, await weekPage(lists, deps));
    const text = `${told.title}\n\n${told.plain}`;

    if (dryRun) {
        return { ...blank, outcome: "preview", to: routine.deliver, text };
    }

    const sent = await Promise.allSettled(routine.deliver.map((target) => deps.deliver[target](told)));
    const to = routine.deliver.filter((_target, index) => sent[index]?.status === "fulfilled");
    const problems = routine.deliver.flatMap((target, index) => {
        const one = sent[index];
        return one?.status === "rejected" ? [`${target}: ${errorMessage(one.reason)}`] : [];
    });
    const outcome = to.length > 0 ? "told" : "failed";
    const problem = problems.length > 0 ? problems.join("; ") : null;
    end(outcome, problem);
    log.info({ routine: id, outcome, to, problem }, "work routine told");
    return { routine: id, outcome, to, problem, fix: null, text };
}

/** One row for each routine that cannot tell, so its last run says why. */
function keepBlocked({ db, now }: RoutineDeps, blocked: readonly Report[]): void {
    for (const { routine, problem, fix } of blocked) {
        db.run(
            "INSERT OR REPLACE INTO routine_runs (key, routine, ts, outcome, problem) VALUES (?, ?, ?, 'blocked', ?)",
            [`${routine}:blocked`, routine, now.toISOString(), fix === null ? problem : `${problem} (${fix})`]
        );
    }
}

/** `only` tells one routine now, by hand, also when it is off or was told today. */
export async function runRoutines(
    deps: RoutineDeps,
    { only, dryRun }: { only: string | null; dryRun: boolean }
): Promise<Report[]> {
    const found = await due(deps, only);
    const reports = [...found.blocked];

    if (!dryRun) {
        if (found.calendarAnswered) {
            deps.db.run("DELETE FROM routine_runs WHERE outcome = 'blocked'");
        }

        keepBlocked(deps, found.blocked);
    }

    for (const one of found.due) {
        const report = await tell(deps, one, dryRun);

        if (report !== null) {
            reports.push(report);
        }
    }

    return reports;
}

export interface LastRun {
    ts: string;
    outcome: string;
    problem: string | null;
}

export function lastRunOf(db: Database, routine: string): LastRun | null {
    return db
        .query<LastRun, [string]>(
            "SELECT ts, outcome, problem FROM routine_runs WHERE routine = ? ORDER BY ts DESC LIMIT 1"
        )
        .get(routine);
}
