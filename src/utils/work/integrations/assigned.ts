/**
 * Work that stands open under the owner's login in an outside tracker: a review that waits for him, an issue that is
 * assigned to him. A reader gives lists, oldest change first; this file makes them one feed, and each row one item.
 */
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
}

export const assignedCursor = z.strictObject({ at: z.string(), id: z.string() });
export type AssignedCursor = z.infer<typeof assignedCursor>;

/** One list, oldest change first. Pages count from 1. */
export type AssignedList = (page: number) => Promise<{ rows: readonly AssignedWork[]; last: boolean }>;

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const compare = (a: AssignedCursor, b: AssignedCursor) => order(a.at, b.at) || order(a.id, b.id);

/** One list from the cursor on. open: when the list goes on after it, the first moment that is not complete. */
async function readList(list: AssignedList, after: AssignedCursor | null) {
    const found: AssignedWork[] = [];

    for (let page = 1; ; page++) {
        const { rows, last } = await list(page);
        found.push(...(after === null ? rows : rows.filter((row) => compare(row, after) > 0)));
        const end = rows.at(-1)?.at;

        if (last || end === undefined) {
            return { found, open: null };
        }

        // The next page can hold more of the same moment, in an order that the tracker does not name.
        if (found.length > 0 && found[0].at < end) {
            return { found, open: end };
        }
    }
}

/** No list runs past another one: a row is given only when every list is complete up to it. */
export async function assignedPage(ask: {
    lists: readonly AssignedList[];
    cursor: AssignedCursor | null;
    limit: number;
}): Promise<ReadPage<AssignedCursor, AssignedWork>> {
    const read = await Promise.all(ask.lists.map((list) => readList(list, ask.cursor)));
    const open = read.flatMap((list) => list.open ?? []).sort(order)[0];
    const work = read
        .flatMap(({ found }) => found)
        .filter(({ at }) => open === undefined || at < open)
        .sort(compare);
    const things = work.slice(0, ask.limit).map((raw) => {
        const { id, at, scope } = raw;
        return { id, after: { at, id }, scope, at, raw };
    });
    return {
        kind: "page",
        things,
        unreadable: [],
        end: things.at(-1)?.after ?? null,
        more: open !== undefined || work.length > ask.limit,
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
