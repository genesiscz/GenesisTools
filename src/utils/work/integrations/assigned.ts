/**
 * Work that stands open under the owner's login in an outside tracker: a review that waits for him, an issue that is
 * assigned to him. A reader gives lists, oldest change first; this file makes them one feed, and each row one item.
 */
import { workIntegrationUseCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import { isTransportError } from "@genesiscz/utils/net/transport-codes";
import { z } from "zod";
import type { Blocked, Finding, ReadPage, Watch } from "./types";

/** review: he is asked for a review. assigned: it is assigned to him, and it is not his own pull request. */
export type AssignedRole = "review" | "assigned";

export interface AssignedWork {
    /** The tracker's own id and the role, "812/review": it stays when the repository gets another name. */
    id: string;
    /** The last change of any kind: ISO in UTC, in one precision for the whole feed, so the text sorts by time. */
    at: string;
    role: AssignedRole;
    /** The repository or project, as the owner names it in `scopes`. */
    scope: string;
    /** "acme/web#12" */
    place: string;
    title: string;
    url: string;
    author: { name: string; self: boolean } | null;
    /** request: a pull or merge request. */
    kind: "request" | "issue";
    /** The owner's login in this tracker. */
    me: string;
    /** He is a reviewer, and his review is in: nothing waits for him. */
    reviewed?: true;
    /** The review was found through a team of his, which does not prove that it names him. */
    byTeam?: true;
}

/** reader: whom it was read from, an organization or a host and a login. A cursor from before it was saved has none. */
export const assignedCursor = z.strictObject({ at: z.string(), id: z.string(), reader: z.string().optional() });
export type AssignedCursor = z.infer<typeof assignedCursor>;

/**
 * The saved cursor, when it was read from this reader. Another organization or login starts at the first day again,
 * and the origin keys keep what is filed from coming twice.
 */
export function cursorOf(cursor: AssignedCursor | null, reader: string): AssignedCursor | null {
    return cursor?.reader === reader ? cursor : null;
}

/**
 * One list, oldest change first. Pages count from 1. capped: the tracker gives no more of this query, and more matches
 * than these exist.
 */
export type AssignedList = (
    page: number
) => Promise<{ rows: readonly AssignedWork[]; last: boolean; capped?: boolean }>;

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const compare = (a: AssignedCursor, b: AssignedCursor) => order(a.at, b.at) || order(a.id, b.id);

/** One list from the cursor on. open: when the list goes on after it, the first moment that is not complete. */
async function readList(list: AssignedList, after: AssignedCursor | null) {
    const found: AssignedWork[] = [];
    let start: string | undefined;

    for (let page = 1; ; page++) {
        const { rows, last, capped } = await list(page);
        found.push(...(after === null ? rows : rows.filter((row) => compare(row, after) > 0)));
        const end = rows.at(-1)?.at;
        start ??= rows[0]?.at;

        if (last || end === undefined) {
            return { found, open: null };
        }

        // The next page can hold more of the same moment, in an order that the tracker does not name.
        if (found.length > 0 && found[0].at < end) {
            return { found, open: end };
        }

        if (capped) {
            // The window began earlier, so a query that starts at its last moment gets further.
            if (start !== undefined && start < end) {
                return { found, open: end };
            }

            // One moment fills the whole window: the cursor could never pass it.
            throw new Error(
                `More matches changed at ${end} than the tracker gives for one query, so the rest cannot be read. Name fewer places, or start after that moment with --since.`
            );
        }
    }
}

/** No list runs past another one: a row is given only when every list is complete up to it. */
export async function assignedPage(ask: {
    lists: readonly AssignedList[];
    cursor: AssignedCursor | null;
    /** Whom the lists read from; the cursor keeps it. */
    reader: string;
    limit: number;
    /** The names as the owner wrote them: a tracker's names have no case, and the engine compares the text. */
    named?: Iterable<string>;
}): Promise<ReadPage<AssignedCursor, AssignedWork>> {
    const { reader } = ask;
    const cursor = cursorOf(ask.cursor, reader);
    const read = await Promise.all(ask.lists.map((list) => readList(list, cursor)));
    const open = read.flatMap((list) => list.open ?? []).sort(order)[0];
    const work = read
        .flatMap(({ found }) => found)
        .filter(({ at }) => open === undefined || at < open)
        .sort(compare)
        // Two lists can hold one row; the sort is stable, so the row of the earlier list stays.
        .filter((row, index, all) => index === 0 || compare(row, all[index - 1]) !== 0);
    const spelled = new Map([...(ask.named ?? [])].map((name) => [name.toLowerCase(), name]));
    const things = work.slice(0, ask.limit).map((raw) => {
        const { id, at } = raw;
        const scope = spelled.get(raw.scope.toLowerCase()) ?? raw.scope;
        return { id, after: { at, id, reader }, scope, at, raw };
    });
    return {
        kind: "page",
        things,
        unreadable: [],
        // With nothing to give and a later moment still open, every list is read up to that moment, so the next query
        // starts there.
        end:
            things.at(-1)?.after ??
            (open !== undefined && (cursor?.at ?? "") < open ? { at: open, id: "", reader } : null),
        more: open !== undefined || work.length > ask.limit,
    };
}

/**
 * Asks the tracker for each named place under its name. A query that names a place which is gone or renamed can answer
 * nothing without an error, and that must not read as "nothing new".
 */
export async function movedPlaces(ask: {
    integration: string;
    named: Iterable<string>;
    /** The place's name as the tracker writes it now; null when there is no such place for this login. */
    nameNow: (name: string) => Promise<string | null>;
}): Promise<Blocked | null> {
    const moved = await Promise.all(
        [...ask.named].map(async (name) => {
            const now = await ask.nameNow(name);

            if (now === null) {
                return `${name} is not there, or this login cannot see it`;
            }

            return now.toLowerCase() === name.toLowerCase() ? null : `${name} is now ${now}`;
        })
    );
    const problems = moved.filter((problem) => problem !== null);

    if (problems.length === 0) {
        return null;
    }

    return {
        kind: "blocked",
        code: "bad-settings",
        reason: `${problems.join("; ")}. Nothing was read until --scopes names each place as it is called now.`,
        fix: {
            command: workIntegrationUseCommand(ask.integration, `--scopes '{"<name>": "<project>"}'`),
            sentence: "Name the places again.",
        },
    };
}

/** A host that does not answer is no fault of the source: at home, a tracker of the office waits for its VPN. */
export function noAnswer(error: unknown, host: string): Blocked | null {
    if (!(error instanceof Error) || !(error.name === "TimeoutError" || isTransportError(error))) {
        return null;
    }

    return {
        kind: "blocked",
        code: "no-answer",
        reason: `${host} does not answer. This Mac is offline, or the host needs a VPN.`,
        fix: null,
    };
}

/** watch: the event that ends the item. */
export function findAssigned<W extends string>(work: AssignedWork, watch: Watch<W>): Finding<W, "work">[] {
    const { id, role, title, author, place, url, at } = work;

    if (work.reviewed) {
        return [{ kind: "withheld", id, why: "reviewed-already" }];
    }

    return [
        {
            kind: "item",
            id,
            title: role === "review" ? `Review: ${title}` : title,
            type: "task",
            said: { who: author, place, quote: null, link: url, remote: null, at },
            watch,
        },
    ];
}
