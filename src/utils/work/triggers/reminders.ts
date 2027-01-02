/**
 * The reminders the triggers run derives from an item's own fields (w_q6oyrv10 due days, w_uaw57n2p old waits).
 * Nothing is armed on the item: each run reads the due day and the wait of every open item, and a `reminded` change in
 * the journal is the only "told" fact, so a reminder goes out once per item, reminder and key, even when two runs
 * meet. A new reminder is one rule, one row of REMINDERS, one key of ReminderSettings and one notify action appended
 * to NOTIFY_ACTIONS.
 */
import type { Database } from "bun:sqlite";
import { formatLocalDate } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import type { ItemFields } from "../model/item";
import type { NotifyAction } from "../rules/config";
import { CLOSED_STATES } from "./run";
import {
    DEFAULT_REMINDER_SETTINGS,
    REMINDER_IDS,
    REMINDER_LIMITS,
    type ReminderId,
    type ReminderSent,
    type ReminderSettings,
} from "./types";

/** What one item is owed now: `key` makes it once (the due day, the wait's start), `text` follows the item's title. */
export interface Reminder {
    key: string;
    text: string;
}

export interface ReminderRule {
    readonly id: ReminderId;
    /** The notify action its `reminded` change is told as. */
    readonly action: NotifyAction;
    /** The item field it reads: a run looks only at the open items that hold one of these fields. */
    readonly field: "due" | "waitingFor";
    enabled(settings: ReminderSettings): boolean;
    /** null: the setting is off, the item has no such field, or no window is open at `now`. */
    owed(fields: ItemFields, now: Date, settings: ReminderSettings): Reminder | null;
}

/**
 * On the due day, then on the day after, each from the set hour (local time). A day the Mac slept through is not told
 * a day late: the day after has its own line, and an item due long ago sends nothing when the reminders start.
 */
const dueReminder: ReminderRule = {
    id: "due",
    action: "due",
    field: "due",
    enabled: (settings) => settings.due.enabled,
    owed(fields, now, settings) {
        const due = fields.due;

        if (!settings.due.enabled || due === undefined || now.getHours() < settings.due.hour) {
            return null;
        }

        if (due === formatLocalDate(now)) {
            return { key: due, text: `due today, ${due}` };
        }

        const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
        return due === formatLocalDate(yesterday)
            ? { key: `${due}+1`, text: `was due yesterday, ${due}, and is still open` }
            : null;
    },
};

const DAY_MS = 86_400_000;

/** Once per wait (w_uaw57n2p): its `since` is the key, so a new who or what, which restarts `since`, is told again. */
const waitReminder: ReminderRule = {
    id: "wait",
    action: "wait-nudge",
    field: "waitingFor",
    enabled: (settings) => settings.wait.enabled,
    owed(fields, now, settings) {
        const wait = fields.waitingFor;

        if (!settings.wait.enabled || wait === undefined) {
            return null;
        }

        // A snooze (a wait with an `until`, added by the snooze work of the same round) is a wait the owner chose
        // with its own end, so it is never nudged.
        if ("until" in wait && wait.until !== undefined) {
            return null;
        }

        const since = Date.parse(wait.since);
        const days = Math.floor((now.getTime() - since) / DAY_MS);
        return Number.isFinite(days) && days >= settings.wait.afterDays
            ? { key: wait.since, text: `has waited ${days} days for ${wait.who} (${wait.what})` }
            : null;
    },
};

export const REMINDERS = { due: dueReminder, wait: waitReminder } satisfies Record<ReminderId, ReminderRule>;

/** The rule of a stored reminder id; undefined for an id this build does not know. */
export function reminderRuleOf(id: string): ReminderRule | undefined {
    const known = REMINDER_IDS.find((candidate) => candidate === id);
    return known === undefined ? undefined : REMINDERS[known];
}

function intIn(value: number | undefined, limits: { min: number; max: number }, fallback: number): number {
    if (value === undefined || !Number.isFinite(value)) {
        return fallback;
    }

    return Math.max(limits.min, Math.min(limits.max, Math.trunc(value)));
}

/** The machine's reminder settings (`machine.reminders`), each key falling back to DEFAULT_REMINDER_SETTINGS. */
export function resolveReminderSettings(
    raw: { [K in keyof ReminderSettings]?: Partial<ReminderSettings[K]> } | undefined
): ReminderSettings {
    const fallback = DEFAULT_REMINDER_SETTINGS;
    return {
        due: {
            enabled: raw?.due?.enabled ?? fallback.due.enabled,
            hour: intIn(raw?.due?.hour, REMINDER_LIMITS.hour, fallback.due.hour),
        },
        wait: {
            enabled: raw?.wait?.enabled ?? fallback.wait.enabled,
            afterDays: intIn(raw?.wait?.afterDays, REMINDER_LIMITS.afterDays, fallback.wait.afterDays),
        },
        calls: { hold: raw?.calls?.hold ?? fallback.calls.hold },
    };
}

export interface OwedReminder extends Reminder {
    item: string;
    reminder: ReminderId;
}

interface Subject {
    id: string;
    fields: string;
}

const CLOSED = [...CLOSED_STATES];

/** The open items that hold a field one of the enabled rules reads; one of them when `item` names it. */
function subjects(db: Database, settings: ReminderSettings, item?: string): Subject[] {
    const paths = REMINDER_IDS.filter((id) => REMINDERS[id].enabled(settings)).map((id) => `$.${REMINDERS[id].field}`);

    if (paths.length === 0) {
        return [];
    }

    return db
        .query<Subject, string[]>(
            `SELECT id, fields FROM items
             WHERE state NOT IN (${CLOSED.map(() => "?").join(", ")}) AND json_valid(fields)
               AND (${paths.map(() => "json_extract(fields, ?) IS NOT NULL").join(" OR ")})${item !== undefined ? " AND id = ?" : ""}
             ORDER BY id`
        )
        .all(...CLOSED, ...paths, ...(item !== undefined ? [item] : []));
}

/** The reminders the journal holds already, as "<item> <reminder> <key>". */
function toldKeys(db: Database, item?: string): Set<string> {
    const rows = db
        .query<{ item: string; reminder: string | null; key: string | null }, string[]>(
            `SELECT item, json_extract(payload, '$.reminder') AS reminder, json_extract(payload, '$.key') AS key
             FROM changes WHERE kind = 'reminded'${item !== undefined ? " AND item = ?" : ""}`
        )
        .all(...(item !== undefined ? [item] : []));
    return new Set(rows.map((row) => `${row.item} ${row.reminder ?? ""} ${row.key ?? ""}`));
}

/** The reminders the open items are owed at `now` that the journal does not hold yet. */
export function remindersOwed(input: {
    db: Database;
    now: Date;
    settings: ReminderSettings;
    item?: string;
}): OwedReminder[] {
    const told = toldKeys(input.db, input.item);
    return subjects(input.db, input.settings, input.item).flatMap((row) => {
        const fields = SafeJSON.parse(row.fields, { strict: true }) as ItemFields;
        return REMINDER_IDS.flatMap((id) => {
            const owed = REMINDERS[id].owed(fields, input.now, input.settings);
            return owed !== null && !told.has(`${row.id} ${id} ${owed.key}`)
                ? [{ item: row.id, reminder: id, ...owed }]
                : [];
        });
    });
}

/** How many open items a reminder could be about: the triggers view names the daemon task while one is not installed. */
export function reminderSubjectCount(db: Database, settings: ReminderSettings): number {
    return subjects(db, settings).length;
}

/** One reminder pass: each owed reminder is one guarded `remind` write; a dry run only lists them and writes nothing. */
export async function runRemindersOnce(input: {
    db: Database;
    now: Date;
    settings: ReminderSettings;
    dryRun: boolean;
    item?: string;
    remind: (owed: OwedReminder) => Promise<"sent" | "gone">;
}): Promise<ReminderSent[]> {
    const sent: ReminderSent[] = [];

    for (const owed of remindersOwed(input)) {
        if (input.dryRun || (await input.remind(owed)) === "sent") {
            sent.push({ item: owed.item, reminder: owed.reminder, text: owed.text });
        }
    }

    return sent;
}
