/**
 * How a time of an item reads and which tone it takes (round 4, point 13). One function judges every time a view
 * shows: a due day is overdue, due today, due soon (within N days), later, or done with its item; a start day that
 * passed before the work started is late; a snooze that ends today says so; a change or a wait older than N days is
 * stale, and so is an item that stays in its state longer than that state may. The tones are the theme's (`Tone` in
 * vocab.ts), and the text is the dashboard's one date format (dates.ts).
 */
import { cellAge, cellDay, daysFrom, formatDate } from "@app/work/ui/lib/dates";
import { stateFace, type Tone } from "@app/work/ui/lib/vocab";
import { type ItemState, isOpenState } from "@genesiscz/utils/work/model/vocab";

/** How a time reads: as fits its place, always relative ("3 h ago", "in 2 d"), or always as a date. */
export const TIME_TEXTS = ["auto", "relative", "absolute"] as const;

export type TimeText = (typeof TIME_TEXTS)[number];

export const TIME_TEXT_LABEL: Record<TimeText, string> = { auto: "As fits", relative: "Relative", absolute: "Dates" };

export function isTimeText(value: string): value is TimeText {
    return TIME_TEXTS.some((text) => text === value);
}

/** The times of an item the views show. A plan day (due, start, snooze end) and a moment (the rest) read apart. */
export type TimeKind =
    | "due"
    | "start"
    | "snoozedUntil"
    | "created"
    | "updated"
    | "closed"
    | "waitingSince"
    /** Since when the item is in its state (the In state column). */
    | "stateSince";

/**
 * The whole days an item may stay in a state before it is stale, when the settings name none (their `staleDays` has
 * the same defaults, M3-14). Other states never go stale.
 */
export const STATE_STALE_DAYS: Partial<Record<string, number>> = { active: 3, fixed: 7, reopened: 2 };

/** The time settings (`time` in the web settings). */
export interface TimeOptions {
    text: TimeText;
    /** Colour the times; off, every time keeps the ink of its place and only the tooltip says what it means. */
    tones: boolean;
    /** A due day this many days ahead, or fewer, is due soon. */
    soonDays: number;
    /** A change or a wait older than this many days is stale. */
    staleDays: number;
}

export const TIME_DEFAULTS: TimeOptions = { text: "auto", tones: true, soonDays: 3, staleDays: 14 };

export type TimeStatus = "overdue" | "today" | "soon" | "later" | "done" | "stale" | "plain";

export interface TimeVerdict {
    status: TimeStatus;
    /** Absent: the time keeps the ink of its place. */
    tone?: Tone;
    /** What the status means, for the tooltip and a screen reader ("2 days overdue"); absent when it says nothing. */
    words?: string;
}

const PLAN_DAYS: ReadonlySet<TimeKind> = new Set<TimeKind>(["due", "start", "snoozedUntil"]);

/** The states in which the work has started: a start day behind them is no longer late. */
const STARTED: ReadonlySet<ItemState> = new Set<ItemState>(["active", "fixed"]);

const KIND_WORD: Record<TimeKind, string> = {
    due: "Due",
    start: "Starts",
    snoozedUntil: "Snoozed until",
    created: "Created",
    updated: "Changed",
    closed: "Closed",
    waitingSince: "Waiting since",
    stateSince: "In this state since",
};

function days(count: number): string {
    return count === 1 ? "1 day" : `${count} days`;
}

function dueVerdict(ahead: number, open: boolean, soonDays: number): TimeVerdict {
    if (!open) {
        return { status: "done", tone: "muted" };
    }

    if (ahead < 0) {
        return { status: "overdue", tone: "danger", words: `${days(-ahead)} overdue` };
    }

    if (ahead === 0) {
        return { status: "today", tone: "warn", words: "due today" };
    }

    if (ahead <= soonDays) {
        return { status: "soon", tone: "info", words: ahead === 1 ? "due tomorrow" : `due in ${days(ahead)}` };
    }

    return { status: "later" };
}

function startVerdict(ahead: number, state: ItemState): TimeVerdict {
    if (!isOpenState(state)) {
        return { status: "done", tone: "muted" };
    }

    if (STARTED.has(state)) {
        return { status: "plain" };
    }

    if (ahead < 0) {
        return { status: "overdue", tone: "warn", words: `not started, ${days(-ahead)} late` };
    }

    if (ahead === 0) {
        return { status: "today", tone: "info", words: "starts today" };
    }

    return { status: "later" };
}

function staleVerdict({
    age,
    open,
    staleDays,
    words,
}: {
    age: number;
    open: boolean;
    staleDays: number;
    words: string;
}) {
    if (!open || age <= staleDays) {
        return { status: "plain" } satisfies TimeVerdict;
    }

    return { status: "stale", tone: "warn", words: `${words} ${days(age)}` } satisfies TimeVerdict;
}

function stateVerdict(age: number, state: ItemState, open: boolean, limit: number | undefined): TimeVerdict {
    if (!open || limit === undefined || age <= limit) {
        return { status: "plain" };
    }

    const words = `${stateFace(state).label.toLowerCase()} for ${days(age)}, longer than the ${days(limit)} it may`;
    return { status: "stale", tone: "warn", words };
}

function judge(
    kind: TimeKind,
    ahead: number,
    state: ItemState,
    options: TimeOptions,
    stateDays: Partial<Record<string, number>>
): TimeVerdict {
    const open = isOpenState(state);

    switch (kind) {
        case "due":
            return dueVerdict(ahead, open, options.soonDays);
        case "start":
            return startVerdict(ahead, state);
        case "snoozedUntil":
            return ahead <= 0 ? { status: "today", tone: "info", words: "comes back today" } : { status: "later" };
        case "updated":
            return staleVerdict({ age: -ahead, open, staleDays: options.staleDays, words: "no change in" });
        case "waitingSince":
            return staleVerdict({ age: -ahead, open, staleDays: options.staleDays, words: "waiting" });
        case "stateSince":
            return stateVerdict(-ahead, state, open, stateDays[state]);
        default:
            return { status: "plain" };
    }
}

export interface TimeInput {
    kind: TimeKind;
    /** A day (YYYY-MM-DD), a local minute (YYYY-MM-DDTHH:mm) or an ISO timestamp. */
    at: string;
    /** The item's state: the plan of a closed item reads quiet, and only an open item goes stale. */
    state: ItemState;
    options: TimeOptions;
    /** The days each state may last before it is stale (the settings' `staleDays`); only "stateSince" reads them. */
    stateDays?: Partial<Record<string, number>>;
    now?: Date;
}

/**
 * The status and tone of one time, by whole calendar days from `now`: the day before, the day itself and the day
 * after are three different answers. With the tones off the status and its words stay, the tone goes.
 */
export function timeVerdict({
    kind,
    at,
    state,
    options,
    stateDays = STATE_STALE_DAYS,
    now = new Date(),
}: TimeInput): TimeVerdict {
    const ahead = daysFrom(at, now);

    if (ahead === undefined) {
        return { status: "plain" };
    }

    const verdict = judge(kind, ahead, state, options, stateDays);

    if (options.tones || verdict.tone === undefined) {
        return verdict;
    }

    return verdict.words === undefined ? { status: verdict.status } : { status: verdict.status, words: verdict.words };
}

function clock(at: string): string {
    const date = new Date(at);
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** True when a time reads relative ("3 h ago", "in 2 d") in its place: always, or "auto" for a moment in a cell. */
export function readsRelative({ kind, text, room }: { kind: TimeKind; text: TimeText; room: "cell" | "row" }): boolean {
    return text === "relative" || (text === "auto" && room === "cell" && !PLAN_DAYS.has(kind));
}

/**
 * The text of a time. "auto" reads a plan day as a date and a moment in a narrow cell as relative; a property row
 * ("row") has the room for the day and the clock. A date of a moment in a cell is its clock on its own day. A cell
 * reads the short forms ("5 m", "in 3 d", "Dec 18", "Mar 2028"), so a time is never cut to "7 min a…" (X-08); the
 * exact time is in the tooltip.
 */
export function timeText({
    kind,
    at,
    text,
    room = "cell",
    now = new Date(),
}: {
    kind: TimeKind;
    at: string;
    text: TimeText;
    room?: "cell" | "row";
    now?: Date;
}): string {
    if (readsRelative({ kind, text, room })) {
        // A change is never ahead of now: a page's clock is up to a minute behind a row that changed just now.
        const from = !PLAN_DAYS.has(kind) && new Date(at) > now ? new Date(at) : now;
        return room === "cell" ? cellAge(at, from) : formatDate(at, "relative", from);
    }

    const isDay = /^\d{4}-\d{2}-\d{2}$/.test(at);

    if (room === "cell") {
        return !isDay && daysFrom(at, now) === 0 ? clock(at) : cellDay(at, now);
    }

    return formatDate(at, isDay ? "day" : "dayTime", now);
}

/**
 * The short words a toned time shows on screen, so the colour is never its only cue ("3 d late", "today", "in 2 d",
 * "stale"); absent for a time that carries no tone.
 */
export function timeMark({ at, verdict, now = new Date() }: { at: string; verdict: TimeVerdict; now?: Date }) {
    if (verdict.tone === undefined) {
        return undefined;
    }

    const ahead = daysFrom(at, now) ?? 0;

    switch (verdict.status) {
        case "overdue":
            return `${-ahead} d late`;
        case "today":
            return "today";
        case "soon":
            return ahead === 1 ? "tomorrow" : `in ${ahead} d`;
        case "stale":
            return "stale";
        default:
            return undefined;
    }
}

/** The tooltip of a time: what it is, the exact day and time, and what its tone means ("Due Dec 18 (2 days overdue)"). */
export function timeTip({
    kind,
    at,
    verdict,
    now = new Date(),
}: {
    kind: TimeKind;
    at: string;
    verdict: TimeVerdict;
    now?: Date;
}): string {
    const exact = `${KIND_WORD[kind]} ${formatDate(at, "dayTime", now)}`;
    return verdict.words === undefined ? exact : `${exact} (${verdict.words})`;
}
