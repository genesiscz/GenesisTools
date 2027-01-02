/**
 * The data hooks of the dashboard. Reads are queries keyed by method and params, so the live link can mark them
 * stale. A write shows its effect in the cached outlines at once, and a refused write puts the old rows back and
 * throws the store's own diagnostics.
 */
import { parentOf } from "@app/work/ui/components/item-path";
import { workerWords } from "@app/work/ui/components/worker-words";
import { forgetUploads } from "@app/work/ui/features/comments/attachment-model";
import {
    callWork,
    callWorkLoose,
    newRequestId,
    unwrapWork,
    WorkCallError,
    type WorkCallOptions,
    type WorkInput,
} from "@app/work/ui/lib/api";
import { WORK_CLIENT_MODE } from "@app/work/ui/lib/connection";
import { formatDate } from "@app/work/ui/lib/dates";
import { moveInOutline, type OutlineMove, outlineParams, patchOutline, refineOutline } from "@app/work/ui/lib/outline";
import { parseWorkSearch, type WorkSearch } from "@app/work/ui/lib/search";
import { resetWorkSettings } from "@app/work/ui/lib/settings";
import { pushUndo, type UndoEntry, type UndoResult, workUndo } from "@app/work/ui/lib/undo";
import { type StateVerb, VERB_STATE } from "@app/work/ui/lib/verbs";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Reply } from "@genesiscz/utils/output/reply";
import type { WorkMethodName } from "@genesiscz/utils/work/api";
import type { WorkResults } from "@genesiscz/utils/work/handlers";
import type { CloseCheck, Item, WaitingFor } from "@genesiscz/utils/work/model/item";
import { isNotSignedIn } from "@genesiscz/utils/work/remote/client";
import type { SessionRow } from "@genesiscz/utils/work/sessions";
import type { OutlineResult } from "@genesiscz/utils/work/tree";
import {
    keepPreviousData,
    MutationCache,
    QueryCache,
    QueryClient,
    type QueryKey,
    queryOptions,
    useMutation,
    useQuery,
    useQueryClient,
} from "@tanstack/react-query";
import { useCallback } from "react";

export const workKeys = {
    all: ["work"] as const,
    /** Every query of one method. */
    of: (method: WorkMethodName) => ["work", method] as const,
    method: <M extends WorkMethodName>(method: M, params: WorkInput<M>) => ["work", method, params] as const,
};

/** The key of the signed-in person's own answer on a hosted store; null in it means "not signed in". */
export const MINE_KEY = ["work-auth", "mine"] as const;

/** The key of the tab's server and its entry (the sign-in gate reads it). */
export const CONNECTION_KEY = ["work-connection"] as const;

/** The two queries that are no person's answer: who is signed in, and the server of the tab. */
function outlivesPerson(key: QueryKey): boolean {
    return key[0] === CONNECTION_KEY[0] || (key[0] === MINE_KEY[0] && key[1] === MINE_KEY[1]);
}

/**
 * Another person, or none, in this tab: every answer of the one who left goes, whatever its key (an item's tracker
 * copy too), and so do their own settings. Only the person query and the connection stay.
 */
export function forgetPerson(client: QueryClient): void {
    client.removeQueries({ predicate: (query) => !outlivesPerson(query.queryKey) });
    resetWorkSettings();
    forgetUploads();
    workUndo.clear();
}

/**
 * The session of this browser ended while the shell was open (revoked, signed out in another tab): the sign-in gate
 * reads null and shows the join screen again, and no answer of the person who left stays in the cache. A connection
 * that failed at page load is read again here, so the gate can show the join screen once the server is back.
 */
export function signedOut(client: QueryClient): void {
    if (client.getQueryState(CONNECTION_KEY)?.status === "error") {
        void client.refetchQueries({ queryKey: CONNECTION_KEY });
    }

    if (client.getQueryData(MINE_KEY) === null) {
        return;
    }

    client.setQueryData(MINE_KEY, null);
    forgetPerson(client);
}

/**
 * The query client of a tab, with the dashboard's defaults. A read that fails keeps the data of its last good read
 * (nothing here removes, resets or empties a query), so a list keeps its rows under the line of its ReadError (Y-01).
 * In the client build (`hosted`), any read or write refused NOT_SIGNED_IN signs the tab out in this one place; the
 * loopback dashboard of a Mac never meets it.
 */
export function workQueryClient(options: { hosted?: boolean } = {}): QueryClient {
    const hosted = options.hosted ?? import.meta.env.MODE === WORK_CLIENT_MODE;
    const onError = (error: unknown): void => {
        if (hosted && isNotSignedIn(error)) {
            signedOut(client);
        }
    };
    const client: QueryClient = new QueryClient({
        queryCache: new QueryCache({ onError }),
        mutationCache: new MutationCache({ onError }),
        defaultOptions: {
            queries: {
                // The events stream marks a query stale when its items change, so a read can stay fresh for a while.
                staleTime: 30_000,
                retry: 1,
                refetchOnWindowFocus: false,
                // A hidden tab reads nothing when the network comes back: the events stream says what it missed, and
                // the tab reads that once when it shows again (lib/live.ts). A visible one reads its stale queries.
                refetchOnReconnect: () => typeof document === "undefined" || document.visibilityState !== "hidden",
            },
            // A write while the network is gone fails at once with its error under the field, instead of waiting
            // paused and being sent later without a word (W3-11).
            mutations: { networkMode: "always" },
        },
    });
    return client;
}

/** The query of one read method. Its key starts with "work" and the method, so an event can mark it stale. */
export function workQuery<M extends WorkMethodName>(method: M, params: WorkInput<M>, call?: WorkCallOptions) {
    return queryOptions({
        queryKey: workKeys.method(method, params),
        queryFn: async () => unwrapWork(method, await callWork(method, params, call)),
    });
}

/** The reply of a write that the store took. `receipt.changes` is empty when the write changed nothing. */
export type WorkOk<M extends WorkMethodName> = Extract<Reply<WorkResults[M]>, { ok: true }>;

export interface WorkWrite<M extends WorkMethodName> {
    params: WorkInput<M>;
    call?: WorkCallOptions;
    /** What the cached outlines show until the reply is here. A refused write puts the old rows back. */
    optimistic?: (outline: OutlineResult) => OutlineResult;
    /**
     * The hooks put a write that the store can take back on the undo stack, with a note. False leaves it off (a
     * view with its own undo); a string replaces the note's words.
     */
    undo?: false | string;
}

function taken<M extends WorkMethodName>(method: M, reply: Reply<WorkResults[M]>): WorkOk<M> {
    if (!reply.ok) {
        throw new WorkCallError(method, reply.diagnostics);
    }

    return reply;
}

/**
 * A move's reply holds the rank the item has now. The cached outlines get it at once, so a move that is planned before
 * the next read does not take the old one.
 */
function keepMovedRank(client: QueryClient, method: string, params: object, data: unknown): void {
    const ref: unknown = Reflect.get(params, "ref");
    const rank = method === "move" && typeof ref === "string" ? movedRank(data, ref) : undefined;

    if (rank === undefined) {
        return;
    }

    client.setQueriesData<OutlineResult>({ queryKey: workKeys.of("outline") }, (old) =>
        old === undefined
            ? old
            : { ...old, nodes: old.nodes.map((node) => (node.ref === ref ? { ...node, rank } : node)) }
    );
}

/**
 * One write through the web door. It carries a request id, so the live link drops the echo of this tab's own write.
 * After the reply, or a failure, every work query is marked stale: the store is the truth, the cache only bridges
 * the wait. A dry run touches no cache.
 */
export async function writeWork<M extends WorkMethodName>(
    client: QueryClient,
    method: M,
    write: WorkWrite<M>
): Promise<WorkOk<M>> {
    if (write.call?.dryRun === true) {
        return taken(method, await callWork(method, write.params, write.call));
    }

    const call: WorkCallOptions = { ...write.call, request: write.call?.request ?? newRequestId() };
    const outlines = workKeys.of("outline");
    let before: [QueryKey, OutlineResult | undefined][] = [];
    let written: (OutlineResult | undefined)[] = [];

    if (write.optimistic !== undefined) {
        const optimistic = write.optimistic;
        await client.cancelQueries({ queryKey: outlines });
        before = client.getQueriesData<OutlineResult>({ queryKey: outlines });
        client.setQueriesData<OutlineResult>({ queryKey: outlines }, (old) =>
            old === undefined ? old : optimistic(old)
        );
        written = before.map(([key]) => client.getQueryData<OutlineResult>(key));
    }

    try {
        const reply = taken(method, await callWork(method, write.params, call));
        keepMovedRank(client, method, write.params, reply.data);
        return reply;
    } catch (error) {
        // Only a cache that still holds what this write put there goes back: a later write or a fresher read is not
        // this write's to undo. The invalidation below reads the store again either way.
        for (const [index, [key, data]] of before.entries()) {
            if (client.getQueryData(key) === written[index]) {
                client.setQueryData(key, data);
            }
        }

        throw error;
    } finally {
        void client.invalidateQueries({ queryKey: workKeys.all });
    }
}

/** The params of a write as a plain record, for the undo planner that reads them by name. */
function recordOf(value: unknown): Record<string, unknown> {
    return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};
}

/**
 * A write by method name, for an undo or a redo: the planner builds its params from the store's own values, so the
 * method table's types cannot check them here; the store still judges every param. Every work query goes stale after.
 */
export async function writeWorkLoose(
    client: QueryClient,
    method: string,
    params: Record<string, unknown>,
    call: WorkCallOptions = {}
): Promise<void> {
    await writeForData(client, method, params, call);
}

async function writeForData(
    client: QueryClient,
    method: string,
    params: Record<string, unknown>,
    call: WorkCallOptions
): Promise<unknown> {
    try {
        const sent = { ...call, request: call.request ?? newRequestId() };
        const data = unwrapWork(method, await callWorkLoose(method, params, sent));
        keepMovedRank(client, method, params, data);
        return data;
    } finally {
        void client.invalidateQueries({ queryKey: workKeys.all });
    }
}

const FIELD_LABEL: Record<string, string> = {
    title: "Title",
    type: "Type",
    severity: "Severity",
    for: "For",
    assignee: "Assignee",
    body: "Text",
    acceptance: "Acceptance",
    tags: "Tags",
    start: "Start",
    due: "Due",
    estimate: "Estimate",
    parent: "Parent",
    where: "Where",
    why: "Why",
    userSees: "What a user sees",
    cost: "Cost",
};

/** The keys of an edit that change the wait; any of them can start, change or end the whole wait. */
const WAIT_KEYS: ReadonlySet<string> = new Set(["waitingFor", "waitingWhat", "waitingNote", "waitingLink"]);
/** The keys of an edit that change the close check. */
const CLOSE_CHECK_KEYS: ReadonlySet<string> = new Set(["closeCheck", "closeCheckCommand"]);

/**
 * The edit that puts the whole wait back: who, what, note and link, or no wait. The store starts `since` again when a
 * wait comes back, so an undone "Stop waiting" counts its age from the undo.
 */
function waitBefore(wait: WaitingFor | undefined): Record<string, unknown> {
    return wait === undefined
        ? { waitingFor: null }
        : {
              waitingFor: wait.who,
              waitingWhat: wait.what,
              waitingNote: wait.note ?? null,
              waitingLink: wait.link ?? null,
          };
}

/** The edit that puts the close check back: its text and its command, or no close check. */
function closeCheckBefore(check: CloseCheck | undefined): Record<string, unknown> {
    return check === undefined
        ? { closeCheck: null }
        : { closeCheck: check.text, closeCheckCommand: check.command ?? null };
}

/** The edit keys that cannot be cleared, so an item that had none cannot get its "none" back. */
const NOT_CLEARABLE: ReadonlySet<string> = new Set(["severity", "for", "where", "why", "userSees", "cost"]);

/** What the item holds for each edited key, as edit params (null for none); undefined for a key with no edit form. */
function heldValues(
    shown: Pick<WorkResults["show"], "item" | "ancestors">,
    params: Record<string, unknown>
): Record<string, unknown> | undefined {
    const item = shown.item;
    const fields = recordOf(item.fields);
    const held: Record<string, unknown> = {};

    for (const key of Object.keys(params)) {
        if (key === "ref" || key === "ifRev") {
            continue;
        }

        if (key === "title" || key === "type" || key === "severity" || key === "for") {
            held[key] = item[key] ?? null;
        } else if (key === "tags") {
            held.tags = [...item.tags];
        } else if (key === "body" || key === "acceptance") {
            held[key] = item[key] ?? null;
        } else if (
            key === "start" ||
            key === "due" ||
            key === "estimate" ||
            key === "assignee" ||
            key === "where" ||
            key === "why" ||
            key === "userSees" ||
            key === "cost"
        ) {
            held[key] = fields[key] ?? null;
        } else if (key === "parent") {
            held.parent = shown.ancestors.at(-1)?.ref ?? null;
        } else if (WAIT_KEYS.has(key)) {
            Object.assign(held, waitBefore(item.fields.waitingFor));
        } else if (CLOSE_CHECK_KEYS.has(key)) {
            Object.assign(held, closeCheckBefore(item.fields.closeCheck));
        } else {
            return undefined;
        }
    }

    return held;
}

/** The value each edited key had before, or undefined when one of them cannot be put back. */
export function editInverse(
    shown: WorkResults["show"],
    params: Record<string, unknown>
): Record<string, unknown> | undefined {
    const before = heldValues(shown, params);
    const lost = Object.entries(before ?? {}).some(([key, value]) => value === null && NOT_CLEARABLE.has(key));
    return lost ? undefined : before;
}

function isItem(value: unknown): value is Item {
    const item = recordOf(value);
    return typeof item.id === "string" && Array.isArray(item.tags) && typeof item.fields === "object";
}

/** The edited item as a write's reply shows it. */
function repliedItem(data: unknown, ref: unknown): Item | undefined {
    const items = recordOf(data).items;
    const list = Array.isArray(items) ? items.filter(isItem) : [];
    return list.find((item) => item.id === ref) ?? list[0];
}

/**
 * What an edit left on the item, in the store's own form (a trimmed title, a day for a date word), from the write's
 * reply; the sent params when the reply names no item. A parent is no field of the item, so it is the sent one.
 */
export function writtenValues(data: unknown, params: Record<string, unknown>): Record<string, unknown> {
    const item = repliedItem(data, params.ref);
    const held = item === undefined ? undefined : heldValues({ item, ancestors: [] }, params);

    if (held === undefined) {
        return params;
    }

    return "parent" in params ? { ...held, parent: params.parent } : held;
}

/** The keys that only go back together: a wait, a close check. */
function groupOf(key: string): string {
    if (WAIT_KEYS.has(key)) {
        return "waitingFor";
    }

    return CLOSE_CHECK_KEYS.has(key) ? "closeCheck" : key;
}

/**
 * The one rule of every undo and redo that writes a value: it goes back only while the item still holds what the write
 * left there. A value that changed after the write stays, and is named in `kept`.
 */
export function heldFields({
    written,
    current,
    restore,
}: {
    written: Record<string, unknown>;
    current: Record<string, unknown>;
    restore: Record<string, unknown>;
}): { params: Record<string, unknown>; kept: string[] } {
    const params: Record<string, unknown> = {};
    const kept: string[] = [];

    for (const group of new Set(Object.keys(restore).map(groupOf))) {
        const of = (values: Record<string, unknown>) =>
            SafeJSON.stringify(
                Object.entries(values)
                    .filter(([key]) => groupOf(key) === group)
                    .sort(([left], [right]) => left.localeCompare(right))
            );

        // Already back, or a value the write did not change.
        if (of(current) === of(restore) || of(written) === of(restore)) {
            continue;
        }

        if (of(current) === of(written)) {
            Object.assign(
                params,
                Object.fromEntries(Object.entries(restore).filter(([key]) => groupOf(key) === group))
            );
        } else {
            kept.push(group);
        }
    }

    return { params, kept };
}

const GROUP_WORDS: Record<string, string> = { waitingFor: "wait", closeCheck: "close check" };

export interface HeldEdit {
    ref: string;
    /** What the write being taken back left on the item. */
    written: Record<string, unknown>;
    /** What to put back. */
    restore: Record<string, unknown>;
    call?: WorkCallOptions;
}

/**
 * The edit that may still be sent to take a write back, read against the item now; none when nothing may go back. It
 * names the revision read, so a write that lands in between is refused, not overwritten.
 */
async function heldEdit({
    ref,
    written,
    restore,
    call = {},
}: HeldEdit): Promise<{ params?: Record<string, unknown>; kept: string[]; sending: string[] }> {
    const shown = unwrapWork("show", await callWork("show", { ref }, call));
    const { params, kept } = heldFields({ written, current: heldValues(shown, restore) ?? {}, restore });
    const words = (groups: string[]) =>
        groups.map((group) => {
            const field = GROUP_WORDS[group] ?? (FIELD_LABEL[group] ?? group).toLowerCase();
            return `the ${field} of "${shown.item.title}"`;
        });

    return {
        ...(Object.keys(params).length > 0 ? { params: { ref, ...params, ifRev: shown.item.rev } } : {}),
        kept: words(kept),
        sending: words([...new Set(Object.keys(params).map(groupOf))]),
    };
}

export async function restoreEdit(client: QueryClient, held: HeldEdit): Promise<UndoResult> {
    const { params, kept, sending } = await heldEdit(held);

    if (params === undefined) {
        return { kept };
    }

    // A write that landed after the read above: the store refuses ours, and every field it named stays.
    const refused = await keptWhenRefused(["REV_CONFLICT"], sending, () =>
        writeWorkLoose(client, "edit", params, held.call)
    );
    return { kept: [...kept, ...(refused?.kept ?? [])] };
}

/**
 * The same rule for an inverse that is a whole write (a snooze, a machine setting): it runs only while the value is
 * the one the write left, or already the one it puts back.
 */
export async function whileHeld({
    now,
    written,
    target,
    words,
    run,
}: {
    now: unknown;
    written: unknown;
    target: unknown;
    words: string;
    run: () => Promise<void>;
}): Promise<UndoResult> {
    if (now !== written && now !== target) {
        return { kept: [words] };
    }

    await run();
    return undefined;
}

/** Runs a write that names what it must still find; a refusal with one of `codes` keeps the later value. */
export async function keptWhenRefused(codes: string[], kept: string[], run: () => Promise<void>): Promise<UndoResult> {
    try {
        await run();
    } catch (error) {
        if (error instanceof WorkCallError && error.diagnostics.some((one) => codes.includes(one.code))) {
            return { kept };
        }

        throw error;
    }

    return undefined;
}

/** The place in the order that a move left on the item, from the move's reply. */
export function movedRank(data: unknown, ref: string): string | undefined {
    return repliedItem(data, ref)?.rank;
}

/** One place of an item among its siblings, under the rank it holds there now. */
interface Place {
    rank: string | undefined;
}

const placesOf = new WeakMap<QueryClient, Map<string, Place>>();

/** The place that the last answered move of each item left, by ref. */
const lastPlaceOf = new WeakMap<QueryClient, Map<string, Place>>();

/**
 * The place that `rank` names. The undo of a later move puts the item back there under another rank when an item of
 * another project sits between two siblings, so the entries of both moves hold one `Place` and read the rank from it.
 */
function placeAt(client: QueryClient, ref: string, rank: string | undefined): Place {
    const held = rank === undefined ? undefined : placesOf.get(client)?.get(`${ref} ${rank}`);

    if (held !== undefined && held.rank === rank) {
        return held;
    }

    const place = { rank: undefined };
    landAt(client, ref, place, rank);
    return place;
}

/** Notes the rank under which a write of this client left the item at `place`. */
function landAt(client: QueryClient, ref: string, place: Place, rank: string | undefined): void {
    place.rank = rank;

    if (rank === undefined) {
        return;
    }

    const places = placesOf.get(client) ?? new Map<string, Place>();
    places.set(`${ref} ${rank}`, place);
    placesOf.set(client, places);
}

/**
 * A move back (or again): only while the item still sits under `written`, or already under `params.parent`, and, with
 * `ifRank`, at the place among its siblings that the write being taken back left. An item someone moved or reordered
 * since stays. `onMoved` gets the place this move left, for the next undo or redo.
 */
export async function restorePlace(
    client: QueryClient,
    {
        written,
        params,
        ifRank,
        onMoved,
        call = {},
    }: {
        written: string | null;
        params: Record<string, unknown> & { ref: string };
        ifRank?: string;
        onMoved?: (rank: string | undefined) => void;
        call?: WorkCallOptions;
    }
): Promise<UndoResult> {
    const shown = unwrapWork("show", await callWork("show", { ref: params.ref }, call));
    // The plan parent, never the path above: the path of a handoff member ends at its handoff, which holds no place.
    const now = shown.refs.out.find((reference) => reference.kind === "parent")?.to ?? null;
    const kept = [`the place of "${shown.item.title}"`];

    if (now !== written && now !== params.parent) {
        return { kept };
    }

    const held = { ifParent: now, ...(ifRank !== undefined ? { ifRank } : {}) };

    return keptWhenRefused(["MOVE_STALE", "MOVE_ORDER"], kept, async () => {
        const data = await writeForData(client, "move", { ...params, ...held }, call);
        onMoved?.(movedRank(data, params.ref));
    });
}

/** Puts a comment's old text back, only while it still says what the write being taken back left there. */
export async function restoreComment(
    client: QueryClient,
    {
        ref,
        comment,
        written,
        target,
        call = {},
    }: { ref: string; comment: string; written: string; target: string; call?: WorkCallOptions }
): Promise<UndoResult> {
    const shown = unwrapWork("show", await callWork("show", { ref }, call));
    const line = shown.log.find((change) => change.kind === "commented" && String(change.seq) === comment);
    const payload = line?.payload;
    const text = typeof payload === "object" && payload !== null ? Reflect.get(payload, "text") : undefined;
    const now = typeof text === "string" ? text.trim() : undefined;
    const kept = ["the comment"];

    if (now === undefined || (now !== written.trim() && now !== target.trim())) {
        return { kept };
    }

    return keptWhenRefused(["COMMENT_STALE", "COMMENT_DELETED"], kept, () =>
        writeWorkLoose(client, "commentEdit", { ref, comment, text: target, ifText: now }, call)
    );
}

/** The sessions any face of this tab has read, for the words of a notice; empty before the first read. */
function sessionsInCache(client: QueryClient): SessionRow[] {
    for (const [, rows] of client.getQueriesData<SessionRow[] | null>({ queryKey: ["work-sessions"] })) {
        if (rows !== undefined && rows !== null && rows.length > 0) {
            return rows;
        }
    }

    return [];
}

/** An item's title from what this tab holds (its read, the outlines), else its ref. */
function titleInCache(client: QueryClient, ref: string): string {
    const shown = client.getQueryData<WorkResults["show"]>(workKeys.method("show", { ref }));
    return shown?.item.title ?? placeInCache(client, ref)?.title ?? ref;
}

/**
 * One value of an edit in the words of the screen: a person or a session by name, a day in the app's day format, the
 * parent by its title. Never a session's whole id or an ISO date (V-05).
 */
function valueWords(client: QueryClient, key: string, value: unknown): string {
    if (value === null || value === undefined || value === "") {
        return "none";
    }

    if ((key === "assignee" || key === "for") && typeof value === "string") {
        return workerWords(value, sessionsInCache(client));
    }

    if ((key === "start" || key === "due") && typeof value === "string") {
        return formatDate(value, "day");
    }

    if (key === "estimate" && typeof value === "number") {
        return `${value} h`;
    }

    if (key === "parent" && typeof value === "string") {
        return `"${titleInCache(client, value)}"`;
    }

    return String(value);
}

function editLabel(
    title: string,
    params: Record<string, unknown>,
    words: (key: string, value: unknown) => string
): string {
    const keys = Object.keys(params).filter((key) => key !== "ref" && key !== "ifRev");
    const only = keys.length === 1 ? keys[0] : undefined;

    if (keys.some((key) => WAIT_KEYS.has(key))) {
        return params.waitingFor === null ? `Wait of "${title}" cleared` : `Wait of "${title}" changed`;
    }

    if (keys.some((key) => CLOSE_CHECK_KEYS.has(key))) {
        return `Close check of "${title}" changed`;
    }

    if (only === "assignee") {
        const value = params.assignee;
        return value === null || value === undefined || value === ""
            ? `Assignee of "${title}" cleared`
            : `Gave "${title}" to ${words(only, value)}`;
    }

    if (only !== undefined && only !== "body" && only !== "acceptance" && only !== "tags") {
        return `${FIELD_LABEL[only] ?? only} of "${title}" set to ${words(only, params[only])}`;
    }

    return only !== undefined ? `${FIELD_LABEL[only] ?? only} of "${title}" changed` : `"${title}" edited`;
}

/** The title and the place of a node in the cached outlines: its parent and the siblings around it. */
function placeInCache(
    client: QueryClient,
    ref: string
): { title: string; parent: string | null; rank?: string; above?: string; below?: string } | undefined {
    for (const [, outline] of client.getQueriesData<OutlineResult>({ queryKey: workKeys.of("outline") })) {
        const nodes = outline?.nodes ?? [];
        const at = nodes.findIndex((node) => node.ref === ref);
        const node = nodes[at];

        if (node === undefined) {
            continue;
        }

        // The outline names a row's parent by where it places it (above and via), not by a parent field: a read of
        // `node.parent` found nothing, and the undo of a reorder moved the item to the project's top (X-01).
        const parent = parentOf(node) ?? null;
        // Placed under the same row: the members of two handoffs share a plan parent and a depth, and are no siblings.
        const siblings = nodes.filter(
            (other) => (parentOf(other) ?? null) === parent && other.above === node.above && other.depth === node.depth
        );
        const index = siblings.findIndex((other) => other.ref === ref);
        const above = siblings[index - 1]?.ref;
        return { title: node.title, parent, rank: node.rank, above, below: siblings[index + 1]?.ref };
    }

    return undefined;
}

const UNDO_WHY = "Undone in the dashboard.";

/** The notify actions of the settings page in the words of an undo line. */
const NOTICE_ACTION_WORDS: Record<string, string> = { due: "due-day", "wait-nudge": "old-wait", triggered: "trigger" };

/** The machine settings in the words of an undo line. */
const MACHINE_SETTING_WORDS: Record<string, string> = {
    "triggers.everyMinutes": "how often the triggers run",
    "triggers.onBattery": "the triggers on battery",
    "triggers.batteryEveryMinutes": "how often the triggers run on battery",
    "reminders.due.enabled": "the due-day reminder",
    "reminders.due.hour": "the hour of the due-day reminder",
    "reminders.wait.enabled": "the old-wait nudge",
    "reminders.wait.afterDays": "the days before a wait nudge",
    "links.paths.note": "this Mac's opener of notes",
    "links.paths.code": "this Mac's opener of source files",
    "links.paths.folder": "this Mac's opener of folders",
    "links.paths.file": "this Mac's opener of other files",
};

/** The id of the trigger a write added: the one on the replied item that was not there before. */
function addedTriggerId(data: unknown, known: ReadonlySet<string>): string | undefined {
    const items = recordOf(data).items;
    const fields = recordOf(Array.isArray(items) ? recordOf(items[0]).fields : undefined);
    const defs = Array.isArray(fields.triggers) ? fields.triggers : [];

    for (const def of defs) {
        const id = recordOf(def).id;

        if (typeof id === "string" && !known.has(id)) {
            return id;
        }
    }

    return undefined;
}

/** The id of the outside blocker a block added: the one on the replied item that was not there before. */
function addedBlockerId(data: unknown, known: ReadonlySet<string>): string | undefined {
    const items = recordOf(data).items;
    const fields = recordOf(Array.isArray(items) ? recordOf(items[0]).fields : undefined);
    const blockers = Array.isArray(fields.blockers) ? fields.blockers : [];

    for (const blocker of blockers) {
        const id = recordOf(blocker).id;

        if (typeof id === "string" && !known.has(id)) {
            return id;
        }
    }

    return undefined;
}

function refsParam(params: Record<string, unknown>): string[] {
    if (Array.isArray(params.refs)) {
        return params.refs.filter((ref): ref is string => typeof ref === "string");
    }

    return typeof params.ref === "string" ? [params.ref] : [];
}

function countLabel(verb: string, refs: string[], title: string | undefined): string {
    return refs.length === 1 && title !== undefined ? `${verb} "${title}"` : `${verb} ${refs.length} items`;
}

/**
 * What takes a write back, read before the write: the old values of an edit, the old place of a move, the inverse
 * verb of a state change. Undefined for a write the store has no inverse for (a comment, an accept, a reopen).
 */
/**
 * The call that undoes a notify write (configSet): the same scope, project and surface, with the reply's changes as
 * restore, which puts each cell back only while it still holds what this write left. Undefined when nothing changed.
 */
export function notifyRestoreParams(
    params: Record<string, unknown>,
    data: unknown
): Record<string, unknown> | undefined {
    const changed = recordOf(data).changed;

    if (!Array.isArray(changed) || changed.length === 0) {
        return undefined;
    }

    return {
        scope: params.scope,
        ...(params.project !== undefined ? { project: params.project } : {}),
        ...(params.surface !== undefined ? { surface: params.surface } : {}),
        restore: changed.map((change) => {
            const { type, action, from, to } = recordOf(change);
            return { type, action, from, to };
        }),
    };
}

export async function planUndo(
    client: QueryClient,
    method: string,
    rawParams: unknown,
    call: WorkCallOptions
): Promise<((reply: { data: unknown }) => UndoEntry | undefined) | undefined> {
    const params = recordOf(rawParams);
    const write = (name: string, next: Record<string, unknown>) => () => writeWorkLoose(client, name, next, call);
    const redo = write(method, params);
    const ref = typeof params.ref === "string" ? params.ref : undefined;

    if (method === "edit" && ref !== undefined) {
        const shown = unwrapWork("show", await callWork("show", { ref }, call));
        const before = editInverse(shown, params);
        return before === undefined
            ? undefined
            : (reply) => {
                  const written = writtenValues(reply.data, params);
                  return {
                      label: editLabel(shown.item.title, params, (key, value) => valueWords(client, key, value)),
                      undo: () => restoreEdit(client, { ref, written, restore: before, call }),
                      redo: () => restoreEdit(client, { ref, written: before, restore: written, call }),
                  };
              };
    }

    if (method === "move" && ref !== undefined) {
        const place = placeInCache(client, ref);

        if (place === undefined) {
            return undefined;
        }

        const back = {
            ref,
            parent: place.parent,
            ...(place.above !== undefined
                ? { after: place.above }
                : place.below !== undefined
                  ? { before: place.below }
                  : {}),
        };
        const moved = typeof params.parent === "string" || params.parent === null ? params.parent : place.parent;
        const answered = lastPlaceOf.get(client) ?? new Map<string, Place>();
        lastPlaceOf.set(client, answered);
        const known = answered.get(ref);
        return (reply) => {
            // A move of this item answered since this plan left it where the plan could not read it yet.
            const last = answered.get(ref);
            const from = last !== undefined && last !== known ? last : placeAt(client, ref, place.rank);
            const to = placeAt(client, ref, movedRank(reply.data, ref));
            answered.set(ref, to);
            const again = { ...params, ref };

            return {
                label: `Moved "${place.title}"`,
                undo: () =>
                    restorePlace(client, {
                        written: moved,
                        params: back,
                        ifRank: to.rank,
                        onMoved: (rank) => landAt(client, ref, from, rank),
                        call,
                    }),
                redo: () =>
                    restorePlace(client, {
                        written: place.parent,
                        params: again,
                        ifRank: from.rank,
                        onMoved: (rank) => landAt(client, ref, to, rank),
                        call,
                    }),
            };
        };
    }

    if ((method === "link" || method === "unlink") && ref !== undefined) {
        const other = method === "link" ? "unlink" : "link";
        const word = method === "link" ? "Linked" : "Unlinked";
        // The two items by their titles, never their refs (V-05).
        const named = `"${titleInCache(client, ref)}" and "${titleInCache(client, String(params.to))}"`;
        return () => ({ label: `${word} ${named}`, undo: write(other, params), redo });
    }

    if ((method === "trigger" || method === "untrigger") && ref !== undefined) {
        const shown = unwrapWork("show", await callWork("show", { ref }, call));
        const held = shown.item.fields.triggers ?? [];
        const named = shown.item.title;

        if (method === "untrigger") {
            const def = held.find((one) => one.id === params.id);

            if (def === undefined) {
                return undefined;
            }

            // The trigger comes back under a new id, so the removal has no redo: the id it names is gone.
            const again = {
                ref,
                target: def.target,
                kind: def.kind,
                on: def.on,
                ...(def.arg !== undefined ? { arg: def.arg } : {}),
                effect: def.effect,
            };
            return () => ({ label: `Trigger of "${named}" removed`, undo: write("trigger", again) });
        }

        const known = new Set(held.map((one) => one.id));
        return (reply) => {
            const id = addedTriggerId(reply.data, known);
            return id === undefined
                ? undefined
                : { label: `Trigger of "${named}" added`, undo: write("untrigger", { ref, id }) };
        };
    }

    // A snooze comes back to the day it had, or ends; an unsnooze snoozes to the same day again (w_5ijkz4x5).
    if ((method === "snooze" || method === "unsnooze") && ref !== undefined) {
        const shown = unwrapWork("show", await callWork("show", { ref }, call));
        const wait = shown.item.fields.waitingFor;
        const named = shown.item.title;
        const previous = wait?.until;
        const before =
            previous === undefined
                ? write("unsnooze", { ref })
                : write("snooze", { ref, until: previous, ...(wait?.note !== undefined ? { note: wait.note } : {}) });

        if (method === "unsnooze" && previous === undefined) {
            return undefined;
        }

        const untilNow = async (): Promise<string | undefined> =>
            unwrapWork("show", await callWork("show", { ref }, call)).item.fields.waitingFor?.until;

        return (reply) => {
            const asked = method === "unsnooze" ? undefined : String(params.until);
            const replied = repliedItem(reply.data, ref);
            const until = replied === undefined ? asked : replied.fields.waitingFor?.until;
            const guarded =
                (written: string | undefined, target: string | undefined, run: () => Promise<void>) => async () =>
                    whileHeld({ now: await untilNow(), written, target, words: `the snooze of "${named}"`, run });
            const day = typeof params.until === "string" ? formatDate(params.until, "day") : "a day";

            return {
                label: method === "unsnooze" ? `Unsnoozed "${named}"` : `Snoozed "${named}" until ${day}`,
                undo: guarded(until, previous, before),
                redo: guarded(previous, until, redo),
            };
        };
    }

    // An outside blocker comes back with its target, kind and note; its triggers are armed again (w_v164gb6b).
    if ((method === "block" || method === "unblock") && ref !== undefined) {
        const shown = unwrapWork("show", await callWork("show", { ref }, call));
        const held = shown.item.fields.blockers ?? [];
        const named = shown.item.title;

        if (method === "unblock") {
            const key = String(params.blocker);
            const gone = held.find((one) => one.id === key || one.target === key || one.label === key);

            if (gone === undefined) {
                return undefined;
            }

            const again = {
                ref,
                target: gone.target,
                ...(gone.kind !== undefined ? { kind: gone.kind } : {}),
                ...(gone.note !== undefined ? { note: gone.note } : {}),
            };
            // The blocker comes back under a new id, so the removal has no redo.
            return () => ({ label: `Blocker ${gone.label} of "${named}" removed`, undo: write("block", again) });
        }

        const known = new Set(held.map((one) => one.id));
        return (reply) => {
            const id = addedBlockerId(reply.data, known);
            return id === undefined
                ? undefined
                : { label: `Blocker of "${named}" added`, undo: write("unblock", { ref, blocker: id }) };
        };
    }

    // A removed link or file comes back with its words; a stored copy is still on the disk then.
    if (method === "unpoint" && ref !== undefined) {
        const shown = unwrapWork("show", await callWork("show", { ref }, call));
        const gone = shown.pointers.find((one) => one.kind === params.kind && one.target === params.target);

        if (gone === undefined) {
            return undefined;
        }

        const { label, mime } = gone.meta ?? {};
        const again = {
            ref,
            kind: gone.kind,
            target: gone.target,
            ...(label !== undefined ? { label } : {}),
            ...(mime !== undefined ? { mime } : {}),
        };
        const name = label ?? gone.target.split("/").at(-1);
        return () => ({
            label: `Removed the attachment "${name}" from "${shown.item.title}"`,
            undo: write("point", again),
            redo,
        });
    }

    // A sprint comes back with its name and days; a new one is deleted again (w_jdvvcrif).
    if (method === "sprintSet" || method === "sprintDelete") {
        const project = typeof params.project === "string" ? params.project : call.project;
        const listed = unwrapWork("sprints", await callWork("sprints", project !== undefined ? { project } : {}, call));
        const key = method === "sprintSet" ? (params.id ?? params.name) : params.sprint;
        const word = typeof key === "string" ? key.toLowerCase() : undefined;
        const before = listed.sprints.find(
            (one) => one.id === key || (word !== undefined && one.name.toLowerCase() === word)
        );
        const again = (sprint: { name: string; project: string; start: string; end: string }) => ({
            name: sprint.name,
            project: sprint.project,
            start: sprint.start,
            end: sprint.end,
        });

        if (method === "sprintDelete") {
            return before === undefined
                ? undefined
                : () => ({ label: `Deleted the sprint "${before.name}"`, undo: write("sprintSet", again(before)) });
        }

        if (before !== undefined) {
            const old = again(before);

            return (reply) => {
                const replied = recordOf(recordOf(reply.data).sprint);
                const written = Object.fromEntries(
                    Object.entries(old).map(([field, value]) => [field, replied[field] ?? params[field] ?? value])
                );
                const putBack = (from: Record<string, unknown>, to: Record<string, unknown>) => async () => {
                    const words = `the sprint "${before.name}"`;
                    const fresh = unwrapWork(
                        "sprints",
                        await callWork("sprints", project !== undefined ? { project } : {}, call)
                    );
                    const now = fresh.sprints.find((one) => one.id === before.id);

                    if (now === undefined) {
                        return { kept: [words] };
                    }

                    const current = again(now);
                    const held = heldFields({ written: from, current, restore: to });

                    if (Object.keys(held.params).length > 0) {
                        await write("sprintSet", { id: before.id, ...current, ...held.params })();
                    }

                    return { kept: held.kept.map((field) => `the ${field} of ${words}`) };
                };

                return {
                    label: `Changed the sprint "${before.name}"`,
                    undo: putBack(written, old),
                    redo: putBack(old, written),
                };
            };
        }

        return (reply) => {
            const id = recordOf(recordOf(reply.data).sprint).id;
            return typeof id === "string"
                ? { label: `Added the sprint "${String(params.name)}"`, undo: write("sprintDelete", { sprint: id }) }
                : undefined;
        };
    }

    // A notify rule goes back cell by cell; restore refuses a cell another writer changed since (RULE_CHANGED).
    if (method === "configSet" && params.notify !== undefined) {
        const action = String(recordOf(params.notify).action);
        const words = NOTICE_ACTION_WORDS[action] ?? action;
        return (reply) => {
            const back = notifyRestoreParams(params, reply.data);
            return back === undefined
                ? undefined
                : { label: `Changed where the ${words} notice goes`, undo: write("configSet", back), redo };
        };
    }

    // A machine setting goes back to the value the reply says it had; null removes the key, so the default applies.
    if (method === "machineSet") {
        const path = String(params.path);
        const words = MACHINE_SETTING_WORDS[path] ?? path;
        return (reply) => {
            const from = recordOf(reply.data).from ?? null;
            const to = recordOf(reply.data).to ?? null;
            const putBack = (written: unknown, target: unknown) => async () => {
                // A dry run writes nothing and answers the value the setting has now.
                const probe = await callWorkLoose("machineSet", { path, value: target }, { ...call, dryRun: true });
                const now = recordOf(unwrapWork("machineSet", probe)).from ?? null;

                return whileHeld({
                    now,
                    written,
                    target,
                    words,
                    run: write("machineSet", { path, value: target }),
                });
            };

            return { label: `Changed ${words}`, undo: putBack(to, from), redo: putBack(from, to) };
        };
    }

    const refs = refsParam(params);
    const title = refs.length === 1 && refs[0] !== undefined ? placeInCache(client, refs[0])?.title : undefined;

    if (method === "accept") {
        return () => ({ label: countLabel("Accepted", refs, title), undo: write("unaccept", { refs }), redo });
    }

    if (method === "claim" && ref !== undefined) {
        return () => ({ label: countLabel("Claimed", refs, title), undo: write("release", { ref }), redo });
    }

    if (method === "release" && ref !== undefined) {
        return () => ({ label: countLabel("Released", refs, title), undo: write("claim", { ref }), redo });
    }

    if (method === "finish" || method === "confirm" || method === "drop") {
        const word = { finish: "Finished", confirm: "Confirmed", drop: "Dropped" }[method];
        // The store has no way back to the old state: a reopen is the inverse it has, so the item comes back reopened.
        // Each reopen commits on its own, so a retry of a half-done undo names only the items that are left.
        let left = refs;
        const undo = async () => {
            const asked = left;
            const results = await Promise.allSettled(
                asked.map((one) => write("reopen", { ref: one, why: UNDO_WHY, deliver: "never" })())
            );
            const failed = results.findIndex((result) => result.status === "rejected");
            left = asked.filter((_, index) => results[index]?.status === "rejected");

            if (left.length === 0) {
                left = refs;
            }

            const first = results[failed];

            if (first?.status === "rejected") {
                throw first.reason;
            }
        };
        return () => ({ label: countLabel(word, refs, title), undo, redo });
    }

    if (method === "add") {
        return (reply) => {
            const added = recordOf(reply.data).items;
            const first = Array.isArray(added) ? recordOf(added[0]) : {};
            const id = typeof first.id === "string" ? first.id : undefined;
            const name = typeof first.title === "string" ? first.title : "the new item";

            // There is no delete: the undo of a create drops the item with a reason.
            return id === undefined
                ? undefined
                : {
                      label: `Created "${name}"`,
                      undo: write("drop", {
                          refs: [id],
                          why: "Created by mistake; undone in the dashboard (dropped, not deleted).",
                      }),
                  };
        };
    }

    return undefined;
}

/** Writes, then records the write on the undo stack when it can be taken back and the caller did not opt out. */
async function writeWithUndo<M extends WorkMethodName>(
    client: QueryClient,
    method: M,
    write: WorkWrite<M>
): Promise<WorkOk<M>> {
    const wanted = write.undo !== false && write.call?.dryRun !== true;
    let plan: Awaited<ReturnType<typeof planUndo>>;

    if (wanted) {
        try {
            plan = await planUndo(client, method, write.params, write.call ?? {});
        } catch (error) {
            // A failed read of the old values costs the undo, never the write.
            console.debug("[work] no undo for this write", method, error);
        }
    }

    const reply = await writeWork(client, method, write);
    const entry = reply.data !== null && reply.ok ? plan?.(reply) : undefined;

    if (entry !== undefined) {
        pushUndo(typeof write.undo === "string" ? { ...entry, label: write.undo } : entry);
    }

    return reply;
}

/** The tree of a project for the URL's search. The rows of the last search stay while the next one loads. */
export function useOutline(project: string, search: WorkSearch) {
    const { for: forWhom, dueFrom, dueTo } = search;
    // The severity filter is refined here only when it holds "none"; joined, so a new array of the same values keeps it.
    const severities = search.severity?.includes("none") ? search.severity.join(",") : undefined;
    const select = useCallback(
        (data: OutlineResult) =>
            refineOutline(data, {
                for: forWhom,
                dueFrom,
                dueTo,
                severity: severities === undefined ? undefined : parseWorkSearch({ severity: severities }).severity,
            }),
        [forWhom, dueFrom, dueTo, severities]
    );

    return useQuery({
        ...workQuery("outline", outlineParams(project, search), { project }),
        select,
        placeholderData: keepPreviousData,
    });
}

/** One item with its path, its children, its references and its log. */
export function useItem(ref: string | undefined) {
    return useQuery({ ...workQuery("show", { ref: ref ?? "" }), enabled: ref !== undefined });
}

/** The counts per state, type, severity, tag and worker of a project, or of one subtree. */
export function useFacets(project: string, root?: string) {
    return useQuery(workQuery("facets", root === undefined ? { project } : { project, root }, { project }));
}

/** Any write method. Pass `optimistic` when the outline can show the effect before the reply. */
export function useWorkWrite<M extends WorkMethodName>(method: M) {
    const client = useQueryClient();
    return useMutation({ mutationFn: (write: WorkWrite<M>) => writeWithUndo(client, method, write) });
}

/** A move in the tree or the order. The cached outlines show it at once. */
export function useMove(project: string) {
    const client = useQueryClient();
    return useMutation({
        mutationFn: (move: OutlineMove) =>
            writeWithUndo(client, "move", {
                params: move,
                call: { project },
                optimistic: (outline) => moveInOutline(outline, move),
            }),
    });
}

export { type StateVerb, VERB_STATE };

function refsOf(params: { ref: string } | { refs: string[] }): string[] {
    return "refs" in params ? params.refs : [params.ref];
}

/** A verb that changes the state. The cached outlines show the new state at once, with the counts above it. */
export function useStateVerb<V extends StateVerb>(verb: V, project: string) {
    const client = useQueryClient();
    return useMutation({
        mutationFn: (write: { params: WorkInput<V>; call?: WorkCallOptions; undo?: false | string }) =>
            writeWithUndo<V>(client, verb, {
                params: write.params,
                call: { project, ...write.call },
                undo: write.undo,
                optimistic: (outline) => patchOutline(outline, refsOf(write.params), { state: VERB_STATE[verb] }),
            }),
    });
}
