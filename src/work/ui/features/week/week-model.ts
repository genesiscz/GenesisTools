/** Where each proposal stands after the moves of a person, and what a day still has room for. Pure. */
import { formatDate } from "@app/work/ui/lib/dates";
import type { WeekProposal, WeekResult } from "@genesiscz/utils/work/week/shapes";

export const LEFT_OUT = "out";

/** The day a person moved a row to, or LEFT_OUT. */
export type Moves = Readonly<Record<string, string>>;

export interface PlacedRow {
    proposal: WeekProposal;
    start: string;
    due: string;
    parts: { day: string; hours: number }[];
    moved: boolean;
}

const openDays = (week: WeekResult) => week.days.filter(({ past }) => !past).map(({ day }) => day);

/** The parts of a row that starts on an open day: on the open days that follow, the ones on one day added up. */
function partsFrom(proposal: WeekProposal, start: string, open: readonly string[]): PlacedRow["parts"] {
    const at = open.indexOf(start);
    const hours = new Map<string, number>();

    for (const [index, part] of proposal.days.entries()) {
        const day = open[Math.min(at + index, open.length - 1)] ?? start;
        hours.set(day, (hours.get(day) ?? 0) + part.hours);
    }

    return [...hours].map(([day, sum]) => ({ day, hours: Math.round(sum * 100) / 100 }));
}

/** The days a row can go to: not over, and no part of the row after a due day that is still to come. */
export function daysFor(proposal: WeekProposal, week: WeekResult): string[] {
    const { ownDue } = proposal;
    const open = openDays(week);
    return ownDue === null || ownDue < week.today
        ? open
        : open.filter((day) => partsFrom(proposal, day, open).every((part) => part.day <= ownDue));
}

/** The row as it stands, or null when it is left out. A move keeps the sizes of its parts, on the days that follow. */
export function placedRow(proposal: WeekProposal, moves: Moves, week: WeekResult): PlacedRow | null {
    const move = moves[proposal.ref];

    if (move === LEFT_OUT) {
        return null;
    }

    if (move === undefined || move === proposal.start || !daysFor(proposal, week).includes(move)) {
        return { proposal, start: proposal.start, due: proposal.due, parts: proposal.days, moved: false };
    }

    const parts = partsFrom(proposal, move, openDays(week));
    const last = parts.at(-1)?.day ?? move;
    return { proposal, start: move, due: proposal.ownDue ?? last, parts, moved: true };
}

export function placedRows(week: WeekResult, moves: Moves): PlacedRow[] {
    return week.proposals.flatMap((proposal) => placedRow(proposal, moves, week) ?? []);
}

/** Hours a day still has after the rows that stand on it; negative when they are more than its room, null when
 * nobody knows its room. */
export function roomOf(day: WeekResult["days"][number], rows: readonly PlacedRow[]): number | null {
    if (day.room === null) {
        return null;
    }

    const used = rows.reduce(
        (sum, row) => sum + row.parts.reduce((part, one) => part + (one.day === day.day ? one.hours : 0), 0),
        0
    );
    return Math.round((day.room - used) * 100) / 100;
}

/** The day a week opens at when its columns do not all fit: today, else the first day with a proposal. */
export function dayToShow(week: WeekResult): string | undefined {
    return week.days.some(({ day }) => day === week.today)
        ? week.today
        : week.days.find(({ day }) => week.proposals.some(({ start }) => start === day))?.day;
}

/** Scrolls the row of days sideways only, so that the column of `day` stands at its left edge. */
export function showDay(row: Pick<HTMLElement, "querySelector" | "getBoundingClientRect" | "scrollLeft">, day: string) {
    const column = row.querySelector(`[data-week-day="${day}"]`);

    if (column !== null) {
        row.scrollLeft += column.getBoundingClientRect().left - row.getBoundingClientRect().left;
    }
}

const WEEKDAY = new Intl.DateTimeFormat("en-US", { weekday: "short" });

/** "Tue, Jan 5" in the date words of every other page, read at noon so that no clock change moves the day. */
export function dayTitle(day: string): string {
    return `${WEEKDAY.format(new Date(`${day}T12:00:00`))}, ${formatDate(day, "day")}`;
}

/** The reason of the plan names its days as the store writes them (2027-01-11); the page writes them as its columns do. */
export function reasonWords(why: string): string {
    return why.replace(/\b\d{4}-\d{2}-\d{2}\b/g, (day) => formatDate(day, "day"));
}

/** The Monday one week before or after. */
export function shiftWeek(monday: string, weeks: number): string {
    const date = new Date(`${monday}T12:00:00`);
    date.setDate(date.getDate() + 7 * weeks);
    return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
        .map((part) => String(part).padStart(2, "0"))
        .join("-");
}
