/**
 * Whom the owner waits for, by person, because one message covers all that a person owes. The rows are the waits of
 * open items; what an agent or an integration marked counts too, and each row says since when.
 */
import type { Database } from "bun:sqlite";
import { SafeJSON } from "@genesiscz/utils/json";
import type { ItemFields } from "../model/item";
import { waitsForOwner } from "../model/wait";
import { foundUnaccepted } from "../store/rows";
import { CLOSED_STATES } from "../triggers/run";
import type { PersonWaits, WaitedItem } from "../wire";

const DAY_MS = 86_400_000;

interface Row {
    id: string;
    title: string;
    fields: string;
}

export interface WaitsAsk {
    db: Database;
    now: Date;
    /** The age a wait needs to show its person, and the rest time after a reminder. 0 shows every wait. */
    days: number;
    who?: string;
}

const daysSince = (since: string, now: Date) => Math.max(0, Math.floor((now.getTime() - Date.parse(since)) / DAY_MS));

const samePerson = (who: string) => who.trim().toLowerCase();

const hasCapitals = (who: string) => who !== who.toLowerCase();

/** The longest wait first. A person shows when one wait is `days` old and no reminder is younger than that. */
export function waitsByPerson({ db, now, days, who }: WaitsAsk): PersonWaits[] {
    const closed = [...CLOSED_STATES];
    const rows = db
        .query<Row, string[]>(
            `SELECT id, title, fields FROM items
             WHERE state NOT IN (${closed.map(() => "?").join(", ")}) AND json_valid(fields)
               AND json_extract(fields, '$.waitingFor') IS NOT NULL
             ORDER BY id`
        )
        .all(...closed);
    const wanted = who === undefined ? undefined : samePerson(who);
    const people = new Map<string, { who: string; newest: string; remindedAt: string | null; items: WaitedItem[] }>();

    for (const row of rows) {
        const fields = SafeJSON.parse(row.fields, { strict: true }) as ItemFields;
        const wait = fields.waitingFor;

        // A wait with an end is a snooze: the owner chose it, so nobody is late.
        if (wait === undefined || wait.until !== undefined || waitsForOwner(wait.who)) {
            continue;
        }

        const key = samePerson(wait.who);

        if (wanted !== undefined && key !== wanted) {
            continue;
        }

        const person = people.get(key) ?? { who: wait.who, newest: wait.since, remindedAt: null, items: [] };
        const link = fields.origin?.link ?? wait.link;

        // The shown name keeps its capitals: a newer wait typed in small letters does not take them away.
        const better = Number(hasCapitals(wait.who)) - Number(hasCapitals(person.who));

        if (better > 0 || (better === 0 && wait.since >= person.newest)) {
            person.who = wait.who;
            person.newest = wait.since;
        }

        if (wait.remindedAt !== undefined && (person.remindedAt === null || wait.remindedAt > person.remindedAt)) {
            person.remindedAt = wait.remindedAt;
        }

        person.items.push({
            ref: row.id,
            title: row.title,
            what: wait.what,
            since: wait.since,
            days: daysSince(wait.since, now),
            ...(link !== undefined ? { link } : {}),
            ...(wait.remindedAt !== undefined ? { remindedAt: wait.remindedAt } : {}),
            ...(foundUnaccepted(db, row.id, fields.origin !== undefined) ? { unaccepted: true } : {}),
        });
        people.set(key, person);
    }

    return [...people.values()]
        .flatMap(({ who: name, remindedAt, items }) => {
            const ordered = items.sort((a, b) => a.since.localeCompare(b.since) || a.ref.localeCompare(b.ref));
            const longest = ordered[0]?.days ?? 0;
            const resting = remindedAt !== null && daysSince(remindedAt, now) < days;

            if (longest < days || resting) {
                return [];
            }

            const open = ordered.findLast((item) => item.link !== undefined)?.link;
            return [{ who: name, days: longest, remindedAt, items: ordered, ...(open !== undefined ? { open } : {}) }];
        })
        .sort((a, b) => b.days - a.days || a.who.localeCompare(b.who));
}
