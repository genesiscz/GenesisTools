/**
 * Which items go into a week, and on which days. No model: the order is the due day, then the severity, then the
 * manual order. A due day that an item has already is never moved.
 */
import type { Item } from "../model/item";
import { SEVERITIES } from "../model/vocab";
import { waitsForOwner } from "../model/wait";

/** A piece of a day smaller than this is not worth a part of a larger item. */
const SMALLEST_PART = 30;
const PLANNABLE = new Set(["open", "active", "reopened"]);

export interface WeekRange {
    /** Monday and Sunday, YYYY-MM-DD. */
    first: string;
    last: string;
}

export interface Standing {
    item: Item;
    /** The days of the item that fall into this week. */
    from: string;
    to: string;
    /** It began before this week. */
    goesOn: boolean;
}

/** The owner's own work: nobody is named, or he is. */
const isHis = ({ fields }: Item) => fields.assignee === undefined || waitsForOwner(fields.assignee);

/**
 * `candidates` need a day: open work of his that waits for nobody, is not blocked, has a severity or a due day and
 * has no day in this week. `standing` holds hours of the week already: every item whose days overlap it.
 */
export function sortWeek({
    items,
    week,
    blocked,
}: {
    items: readonly Item[];
    week: WeekRange;
    /** Items that another open item blocks. */
    blocked: ReadonlySet<string>;
}): { candidates: Item[]; standing: Standing[]; unranked: number } {
    const candidates: Item[] = [];
    const standing: Standing[] = [];
    let unranked = 0;
    for (const item of items) {
        if (!PLANNABLE.has(item.state) || !isHis(item)) {
            continue;
        }

        const { start, due } = item.fields;

        const first = (start ?? due)?.slice(0, 10);

        if (first !== undefined) {
            const end = (due ?? start)?.slice(0, 10) ?? first;
            const last = end < first ? first : end;

            if (first <= week.last && last >= week.first) {
                standing.push({
                    item,
                    from: first < week.first ? week.first : first,
                    to: last > week.last ? week.last : last,
                    goesOn: first < week.first,
                });
                continue;
            }
        }

        if (item.fields.waitingFor !== undefined || (item.fields.blockers?.length ?? 0) > 0 || blocked.has(item.id)) {
            continue;
        }

        if (item.severity === undefined && due === undefined) {
            unranked += 1;
            continue;
        }

        candidates.push(item);
    }

    return { candidates: candidates.sort(planOrder), standing, unranked };
}

const severityWeight = ({ severity }: Item) =>
    severity === undefined ? SEVERITIES.length : SEVERITIES.indexOf(severity);
const dueKey = (item: Item) => item.fields.due ?? "9999";

function planOrder(a: Item, b: Item): number {
    return (
        dueKey(a).localeCompare(dueKey(b)) ||
        severityWeight(a) - severityWeight(b) ||
        (a.rank ?? "~").localeCompare(b.rank ?? "~") ||
        a.createdTs.localeCompare(b.createdTs)
    );
}

export interface Room {
    day: string;
    /** Minutes that a proposal can take. */
    minutes: number;
}

export interface Placed {
    item: Item;
    parts: { day: string; minutes: number }[];
    minutes: number;
}

export interface Left {
    item: Item;
    why: string;
}

/** The parts of one item in the days that still have room, or null when the week cannot hold it. */
function partsOf(need: number, rooms: readonly Room[], largest: number): Placed["parts"] | null {
    // An item that fits in a day stays whole, if any day can still take it.
    const whole = need <= largest ? rooms.find((room) => room.minutes >= need) : undefined;

    if (whole !== undefined) {
        return [{ day: whole.day, minutes: need }];
    }

    const parts: Placed["parts"] = [];
    let open = need;

    for (const room of rooms) {
        const take = Math.min(room.minutes, open);

        if (take >= Math.min(open, SMALLEST_PART)) {
            parts.push({ day: room.day, minutes: take });
            open -= take;
        }

        if (open === 0) {
            return parts;
        }
    }

    return null;
}

/** `rooms` are the days that are not over, in order; what an item takes is gone for the next one. */
export function placeItems({
    candidates,
    rooms,
    defaultHours,
    today,
}: {
    candidates: readonly Item[];
    rooms: readonly Room[];
    defaultHours: number;
    today: string;
}): { placed: Placed[]; left: Left[] } {
    const open = rooms.map((room) => ({ ...room }));
    const largest = Math.max(0, ...open.map((room) => room.minutes));
    const placed: Placed[] = [];
    const left: Left[] = [];

    for (const item of candidates) {
        const minutes = Math.round((item.fields.estimate || defaultHours) * 60);
        const parts = partsOf(minutes, open, largest);
        const due = item.fields.due?.slice(0, 10);

        if (parts === null) {
            left.push({ item, why: "The free time of this week is too short for it." });
            continue;
        }

        if (due !== undefined && due >= today && (parts.at(-1)?.day ?? "") > due) {
            left.push({ item, why: `It does not fit before its due day ${due}.` });
            continue;
        }

        for (const part of parts) {
            const room = open.find(({ day }) => day === part.day);

            if (room !== undefined) {
                room.minutes -= part.minutes;
            }
        }

        placed.push({ item, parts, minutes });
    }

    return { placed, left };
}

/** One sentence that says why the item stands where it does in the order. */
export function whyOf(item: Item, today: string): string {
    const due = item.fields.due?.slice(0, 10);
    const severity = item.severity === undefined ? "" : `, severity ${item.severity}`;

    if (due === undefined) {
        return `No due day${severity}.`;
    }

    return due < today
        ? `Late since ${due}${severity}; its due day stays.`
        : `Due ${due}${severity}; its due day stays.`;
}
