/** The two methods of the week plan: `week` reads and proposes, `weekAccept` writes what the owner took. */
import { formatLocalDate, isIsoDay, mondayOfWeek } from "@genesiscz/utils/date";
import { errorMessage } from "@genesiscz/utils/error-message";
import { errorDiagnostic, failReply, okReply, type Reply } from "@genesiscz/utils/output/reply";
import type { Item } from "../model/item";
import { type ItemState, isOpenState } from "../model/vocab";
import { type WorkContext, write } from "../service";
import { selectAllItems, sqlView } from "../store/view";
import { type BusyEvent, freeOfDay, workDays } from "./free";
import { placeItems, type Room, type Standing, sortWeek, whyOf } from "./plan";
import type { WeekAcceptResult, WeekResult, WeekSettings } from "./shapes";

export type BusyRead = { ok: true; events: BusyEvent[] } | { ok: false; reason: string; fix: string | null };

export type BusyReader = (from: Date, to: Date) => Promise<BusyRead>;

const NO_CALENDAR = "This door reads no calendar.";

const hoursOf = (minutes: number) => Math.round((minutes / 60) * 100) / 100;

export interface WeekAsk {
    ctx: WorkContext;
    settings: WeekSettings;
    /** Absent where no calendar can be read. */
    busy: BusyReader | undefined;
    now: Date;
}

/** Items that an open item blocks by a link. */
function blockedIds(ctx: WorkContext): Set<string> {
    const links = ctx.db
        .query<{ id: string; state: ItemState }, []>(
            "SELECT b.to_id AS id, s.state AS state FROM refs b JOIN items s ON s.id = b.from_id WHERE b.kind = 'blocks'"
        )
        .all();
    return new Set(links.flatMap(({ id, state }) => (isOpenState(state) ? [id] : [])));
}

/** The week of `from`, or of today; on a day after the last work day of its week, the next one. */
function anchorOf(from: string | undefined, now: Date, days: readonly number[]): Date {
    if (from !== undefined) {
        const [year = 0, month = 1, day = 1] = from.split("-").map(Number);
        return new Date(year, month - 1, day);
    }

    const today = formatLocalDate(now);
    const anyLeft = workDays(now, days).some((day) => formatLocalDate(day) >= today);
    return anyLeft ? now : new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7);
}

export async function weekPlan(
    { from, projects, withoutCalendar }: { from?: string; projects?: string[]; withoutCalendar?: boolean },
    { ctx, settings, busy, now }: WeekAsk
): Promise<Reply<WeekResult>> {
    const verb = "week";

    if (from !== undefined && !isIsoDay(from)) {
        return failReply(verb, [
            errorDiagnostic("INVALID_DATE", `--from takes a day as YYYY-MM-DD, not "${from}".`, "from"),
        ]);
    }

    if (settings.from >= settings.to) {
        const message = `The working hours ${settings.from} to ${settings.to} are empty. Change machine.week.from or machine.week.to.`;
        return failReply(verb, [errorDiagnostic("WEEK_HOURS", message)]);
    }

    const today = formatLocalDate(now);
    const anchor = anchorOf(from, now, settings.days);
    const monday = mondayOfWeek(anchor);
    const nextMonday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 7);
    const week = {
        first: formatLocalDate(monday),
        last: formatLocalDate(new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6)),
    };
    const calendar: WeekResult["calendar"] = { state: "without", reason: null, fix: null, seen: [] };
    let events: BusyEvent[] = [];

    if (withoutCalendar !== true) {
        const read = await readBusy(busy, monday, nextMonday);

        if (read.ok) {
            events = read.events;
            calendar.state = "read";
            calendar.seen = [...new Set(events.map((event) => event.calendar))].sort();
        } else {
            Object.assign(calendar, { state: "blocked", reason: read.reason, fix: read.fix });
        }
    }

    const items = selectAllItems(ctx.db, {
        states: ["open", "active", "reopened"],
        snoozed: "hide",
        ...(projects !== undefined && projects.length > 0 ? { projects } : {}),
    });
    const { candidates, standing, unranked } = sortWeek({ items, week, blocked: blockedIds(ctx) });
    const free = workDays(anchor, settings.days).map((day) =>
        freeOfDay({ day, from: settings.from, to: settings.to, events, calendars: settings.calendars, now })
    );

    const planned = (freeMinutes: number) => Math.floor((freeMinutes * (100 - settings.keepFree)) / 100);
    const { held, rows: standingRows } = holdStanding({
        standing,
        days: free.filter(({ past }) => !past).map(({ day, freeMinutes }) => ({ day, minutes: planned(freeMinutes) })),
        defaultHours: settings.defaultHours,
        toCome: week.first > today,
    });
    const room = (freeMinutes: number, day: string) => Math.max(0, planned(freeMinutes) - (held.get(day) ?? 0));
    // A calendar that did not answer gives no proposal: a full day would be planned over its meetings.
    const { placed, left } =
        calendar.state === "blocked"
            ? { placed: [], left: [] }
            : placeItems({
                  candidates,
                  rooms: free
                      .filter(({ past }) => !past)
                      .map(({ day, freeMinutes }) => ({ day, minutes: room(freeMinutes, day) })),
                  defaultHours: settings.defaultHours,
                  today,
              });

    return okReply(verb, {
        today,
        monday: week.first,
        // Nobody counted the meetings of a calendar that was not read, so no number about them is given. When it did not
        // answer, the free hours are not known either; a plan without it takes the whole working day.
        days: free.map(({ day, past, meetings, freeMinutes }) => {
            const unknown = calendar.state === "blocked";

            return {
                day,
                past,
                meetings:
                    calendar.state !== "read" ? null : { count: meetings.count, hours: hoursOf(meetings.minutes) },
                free: unknown ? null : hoursOf(freeMinutes),
                standing: hoursOf(held.get(day) ?? 0),
                room: unknown ? null : hoursOf(room(freeMinutes, day)),
            };
        }),
        proposals: placed.map(({ item, parts, minutes }) => proposalOf(item, parts, minutes, today)),
        left: left.map(({ item, why }) => ({ ref: item.id, title: item.title, why })),
        standing: standingRows,
        unranked,
        calendar,
        settings,
    });
}

/**
 * The hours of the items that stand in the week. Each one fills its days from its start, as the plan that gave it the
 * days did, so a long item with a far due day takes its hours once and not a share of every day. What no day can take
 * stands on its first day. In a week to come, an item that began before it holds no hours: an earlier week has them.
 */
function holdStanding({
    standing,
    days,
    defaultHours,
    toCome,
}: {
    standing: readonly Standing[];
    days: readonly Room[];
    defaultHours: number;
    /** The week has not begun. */
    toCome: boolean;
}): { held: Map<string, number>; rows: WeekResult["standing"] } {
    const held = new Map<string, number>();
    const rows: WeekResult["standing"] = [];

    for (const { item, from, to, goesOn } of standing) {
        const span = days.filter(({ day }) => day >= from && day <= to);
        const first = span[0]?.day;

        if (toCome && goesOn) {
            if (first !== undefined) {
                rows.push({ ref: item.id, title: item.title, day: first, hours: 0 });
            }

            continue;
        }

        let open = Math.round((item.fields.estimate || defaultHours) * 60);
        const parts = new Map<string, number>();

        for (const { day, minutes } of span) {
            const take = Math.min(open, Math.max(0, minutes - (held.get(day) ?? 0)));

            if (take > 0) {
                parts.set(day, take);
                open -= take;
            }
        }

        if (open > 0 && first !== undefined) {
            parts.set(first, (parts.get(first) ?? 0) + open);
        }

        for (const [day, minutes] of parts) {
            held.set(day, (held.get(day) ?? 0) + minutes);
            rows.push({ ref: item.id, title: item.title, day, hours: hoursOf(minutes) });
        }
    }

    return { held, rows };
}

async function readBusy(busy: BusyReader | undefined, from: Date, to: Date): Promise<BusyRead> {
    if (busy === undefined) {
        return { ok: false, reason: NO_CALENDAR, fix: null };
    }

    try {
        return await busy(from, to);
    } catch (error) {
        return { ok: false, reason: `The calendar could not be read: ${errorMessage(error)}`, fix: null };
    }
}

function proposalOf(item: Item, parts: { day: string; minutes: number }[], minutes: number, today: string) {
    const ownDue = item.fields.due?.slice(0, 10) ?? null;
    const start = parts[0]?.day ?? today;

    return {
        ref: item.id,
        title: item.title,
        project: item.project,
        severity: item.severity ?? null,
        ownDue,
        start,
        due: ownDue ?? parts.at(-1)?.day ?? start,
        hours: hoursOf(minutes),
        days: parts.map(({ day, minutes: part }) => ({ day, hours: hoursOf(part) })),
        why: whyOf(item, today),
    };
}

export interface AcceptedRow {
    ref: string;
    start: string;
    due: string;
}

/** One edit for each row. Every row is checked before the first one is written. */
export async function weekAccept(
    { items }: { items: readonly AcceptedRow[] },
    { ctx, dryRun, request }: { ctx: WorkContext; dryRun: boolean; request: string | undefined }
): Promise<Reply<WeekAcceptResult>> {
    const verb = "weekAccept";

    if (ctx.actor.kind !== "owner" && !dryRun) {
        const message = "Only the owner accepts a plan of his week. Propose it, and he accepts it on the page /week.";
        return failReply(verb, [errorDiagnostic("OWNER_REQUIRED", message)]);
    }

    const rows: WeekAcceptResult["items"] = [];
    const revs = new Map<string, number>();

    for (const { ref, start, due } of items) {
        const item = sqlView(ctx.db).resolve(ref)?.item;

        if (item === undefined) {
            return failReply(verb, [errorDiagnostic("NOT_FOUND", `No item ${ref}.`, "items")]);
        }

        if (!isIsoDay(start) || !isIsoDay(due)) {
            return failReply(verb, [
                errorDiagnostic("INVALID_DATE", `${item.id}: start and due take a day as YYYY-MM-DD.`, "items"),
            ]);
        }

        const ownDue = item.fields.due?.slice(0, 10);

        if (ownDue !== undefined && due > ownDue) {
            const message = `${item.id} is due on ${ownDue}, and the plan says ${due}. A plan never moves a due day later. Take ${ownDue} or an earlier day, or change the due day with edit first.`;
            return failReply(verb, [errorDiagnostic("DUE_LATER", message, "items")]);
        }

        const before = { start: item.fields.start ?? null, due: item.fields.due ?? null };
        revs.set(item.id, item.rev);
        const checked = await write(ctx, { verb: "edit", ref: item.id, fields: { start, due } }, { dryRun: true });

        if (!checked.ok) {
            return failReply(verb, checked.diagnostics, checked.next);
        }

        rows.push({ ref: item.id, start, due, before });
    }

    if (dryRun) {
        return okReply(verb, { items: rows }, { dryRun });
    }

    for (const [index, { ref, start, due }] of rows.entries()) {
        const written = await write(
            ctx,
            // The revision that was checked: a change that came since then refuses the row.
            { verb: "edit", ref, fields: { start, due }, ifRev: revs.get(ref) },
            request === undefined ? {} : { request: `${request}#${index}` }
        );

        if (!written.ok) {
            return failReply(
                verb,
                written.diagnostics.map((diagnostic) => ({ ...diagnostic, data: { completed: rows.slice(0, index) } })),
                written.next
            );
        }
    }

    return okReply(verb, { items: rows });
}
