/** Where each proposal stands after the moves of a person, and what a day still has room for. Pure. */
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

/** The days a row can go to: not over, and not after a due day that is still to come. */
export function daysFor(proposal: WeekProposal, week: WeekResult): string[] {
    const { ownDue } = proposal;
    return week.days
        .filter(({ past, day }) => !past && (ownDue === null || ownDue < week.today || day <= ownDue))
        .map(({ day }) => day);
}

/** The row as it stands, or null when it is left out. A move keeps the sizes of its parts, on the days that follow. */
export function placedRow(proposal: WeekProposal, moves: Moves, week: WeekResult): PlacedRow | null {
    const move = moves[proposal.ref];

    if (move === LEFT_OUT) {
        return null;
    }

    if (move === undefined || move === proposal.start) {
        return { proposal, start: proposal.start, due: proposal.due, parts: proposal.days, moved: false };
    }

    const open = week.days.filter(({ past }) => !past).map(({ day }) => day);
    const at = open.indexOf(move);

    if (at < 0) {
        return { proposal, start: proposal.start, due: proposal.due, parts: proposal.days, moved: false };
    }

    const parts = proposal.days.map((part, index) => ({
        hours: part.hours,
        day: open[Math.min(at + index, open.length - 1)] ?? move,
    }));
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

const WEEKDAY = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "numeric" });

/** "Tue 5/1", read at noon so that no clock change moves the day. */
export function dayTitle(day: string): string {
    return WEEKDAY.format(new Date(`${day}T12:00:00`));
}

/** The Monday one week before or after. */
export function shiftWeek(monday: string, weeks: number): string {
    const date = new Date(`${monday}T12:00:00`);
    date.setDate(date.getDate() + 7 * weeks);
    return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
        .map((part) => String(part).padStart(2, "0"))
        .join("-");
}
