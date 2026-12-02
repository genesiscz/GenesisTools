import type { Todo, TodoReminder } from "./types";

const RELATIVE_RE = /^(\d+)(m|h|d|w)$/i;

const MULTIPLIERS: Record<string, number> = {
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
    w: 604_800_000,
};

export function parseReminderTime(input: string, now?: Date): string {
    if (!input) {
        throw new Error("Reminder time cannot be empty");
    }

    const match = input.match(RELATIVE_RE);

    if (match) {
        const amount = parseInt(match[1], 10);
        const unit = match[2].toLowerCase();
        const base = now ?? new Date();
        return new Date(base.getTime() + amount * MULTIPLIERS[unit]).toISOString();
    }

    const dateWithTime = input.match(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

    if (dateWithTime) {
        const parsed = new Date(input.replace(" ", "T"));

        if (Number.isNaN(parsed.getTime())) {
            throw new Error(`Invalid date format: ${input}`);
        }

        return parsed.toISOString();
    }

    const parsed = new Date(input);

    if (Number.isNaN(parsed.getTime())) {
        throw new Error(`Invalid reminder time: ${input}`);
    }

    return parsed.toISOString();
}

/** The label of the alert a todo gets at its own start when the user gave none. */
export const EVENT_START_LABEL = "event start";

/** The label of the copy of an alert that holds a Reminders item's due date when the event owns every other entry. */
export const REMINDERS_ITEM_LABEL = "reminders item";

export type SyncedTarget = "calendar" | "reminders";

/**
 * A target owns an entry only once the platform confirmed an identifier for it.
 * A bare `synced` marker with no `syncId` is a half-written record, never
 * ownership, which is why the short-circuit checks use this too.
 */
export function ownedBy(reminder: TodoReminder, target: SyncedTarget): boolean {
    return reminder.synced === target && Boolean(reminder.syncId);
}

/**
 * Where the event of a todo starts now: its own start, else the latest alert the event owns (the time a sync gave
 * it when the todo had no start). `edit --at` measures how far the start moved from this.
 */
export function startBefore(todo: Pick<Todo, "at" | "reminders">): string | undefined {
    if (todo.at !== undefined) {
        return todo.at;
    }

    const owned = todo.reminders
        .filter((reminder) => ownedBy(reminder, "calendar"))
        .map((reminder) => Date.parse(reminder.at))
        .filter((time) => Number.isFinite(time));

    return owned.length === 0 ? undefined : new Date(Math.max(...owned)).toISOString();
}

/**
 * Where an entry goes when the start of its todo moves from `from` to `to`, or null when it stays.
 *
 * An alert the event owns keeps its distance from the start, as the alarms of the event itself do. A copy of the start
 * (the automatic alert, or the entry that holds the Reminders due date) follows it. An alert a user gave and no event
 * owns stays where it is.
 */
function movedEntry({
    reminder,
    from,
    to,
    at,
}: {
    reminder: TodoReminder;
    from: number;
    to: number;
    at: string;
}): string | null {
    const time = Date.parse(reminder.at);

    if (!Number.isFinite(time) || !Number.isFinite(from) || !Number.isFinite(to)) {
        return null;
    }

    if (ownedBy(reminder, "calendar")) {
        return new Date(time + (to - from)).toISOString();
    }

    const isCopyOfStart = reminder.label === EVENT_START_LABEL || reminder.label === REMINDERS_ITEM_LABEL;

    return isCopyOfStart && time === from ? at : null;
}

/**
 * The alerts a todo carries once it has a start time.
 *
 * "With --at and no --reminder, one alert is placed at the event start" is a promise about the
 * RECORD, so `add` and `edit --at` write it, and `sync` uses the same rule for a record made
 * before they did. A start time that moves takes along the alerts that belong to it (see `movedEntry`);
 * `edit --at` then moves the Calendar event and the Reminders item to the same times.
 */
export function alertsForStart({
    reminders,
    previousAt,
    at,
}: {
    reminders: TodoReminder[];
    previousAt?: string;
    at?: string;
}): TodoReminder[] {
    if (at === undefined) {
        return reminders;
    }

    if (!reminders.some((reminder) => Number.isFinite(Date.parse(reminder.at)))) {
        return [...reminders, { at, label: EVENT_START_LABEL, synced: null }];
    }

    const from = previousAt === undefined ? Number.NaN : Date.parse(previousAt);
    const to = Date.parse(at);

    return reminders.map((reminder) => {
        const moved = movedEntry({ reminder, from, to, at });

        return moved === null ? reminder : { ...reminder, at: moved };
    });
}

export function parseReminders(inputs: string[]): TodoReminder[] {
    return inputs.map((input) => ({
        at: parseReminderTime(input),
        synced: null,
    }));
}
