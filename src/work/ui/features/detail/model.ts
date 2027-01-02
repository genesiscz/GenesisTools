/**
 * The pure part of the item detail: which verbs a state allows, how one change of the log reads, how the references
 * group, and where a dragged child lands. The panel draws these; nothing here reads the store.
 */
import { type ChangeRow, moveWords } from "@app/work/ui/features/activity/activity-model";
import { formatDate } from "@app/work/ui/lib/dates";
import { workKeys } from "@app/work/ui/lib/hooks";
import { PAIRED_WORDS, type PairingFace } from "@app/work/ui/lib/pairing";
import { typedTags } from "@app/work/ui/lib/tags";
import { MENTION_KEY_PREFIX } from "@genesiscz/utils/work/mentions";
import type { Change } from "@genesiscz/utils/work/model/change";
import { actorName } from "@genesiscz/utils/work/model/identity";
import type { Actor, ItemFields, Pointer, Reference } from "@genesiscz/utils/work/model/item";
import {
    ITEM_TYPES,
    type ItemType,
    isOneOf,
    LINK_KINDS,
    type LinkKind,
    REF_KINDS,
    type RefKind,
} from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode, OutlineResult } from "@genesiscz/utils/work/tree";
import { isEventProof, proofWords } from "@genesiscz/utils/work/triggers/types";
import { hashKey, type QueryClient, type QueryKey } from "@tanstack/react-query";

export { allowedVerbs, VERB_ORDER } from "@app/work/ui/lib/verbs";

type Who = Pick<Actor, "kind" | "harness" | "sessionId" | "sessionTitle">;

/**
 * How the tracker copy of an item is kept. It never goes stale by itself, so no change of the store asks the tracker
 * again. With the setting "open", each open of the item reads it anew, a kept copy included.
 */
export function outsideCopyQuery(itemRef: string, mode: "click" | "open") {
    return {
        queryKey: ["work-outside", itemRef],
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: mode === "open" ? ("always" as const) : true,
    };
}

/**
 * Who wrote a change or holds an item, in a few words. A session is always named by its harness and the start of its
 * id, so one session reads the same in the worker row, the created row and every activity line; its title, when the
 * store has one, is in {@link actorTitle}.
 */
export function actorLabel(actor: Who): string {
    if (actor.kind === "owner") {
        return actor.harness.length > 0 ? `Owner · ${actor.harness}` : "Owner";
    }

    if (actor.kind === "legacy") {
        return "The old store";
    }

    if (actor.kind === "connector") {
        const name = actorName(actor.harness);
        return name === actor.harness ? `Connector ${name}` : name;
    }

    const session = actor.sessionId ? actor.sessionId.slice(0, 8) : (actor.sessionTitle ?? "unknown session");
    return `${actor.harness} · ${session}`;
}

/** The longer words for a tooltip: the session's title and its whole id. */
export function actorTitle(actor: Who): string | undefined {
    if (actor.kind !== "agent") {
        return undefined;
    }

    const parts = [actor.sessionTitle, actor.sessionId].filter(
        (part): part is string => typeof part === "string" && part.length > 0
    );
    return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Two letters for the activity marker: the harness, or O for the owner. */
export function actorInitials(actor: Who): string {
    if (actor.kind === "owner") {
        return "O";
    }

    if (actor.kind === "legacy") {
        return "L";
    }

    const words = actor.harness.split(/[^A-Za-z0-9]+/).filter((word) => word.length > 0);
    const letters = words.length > 1 ? `${words[0][0]}${words[1][0]}` : (words[0] ?? "?").slice(0, 2);
    return letters.toUpperCase();
}

function record(value: unknown): Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : {};
}

function text(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

const KEY_WORD: Record<string, string> = {
    body: "text",
    userSees: "what a user sees",
    existedBefore: "existed before",
    waitingFor: "wait",
    closeCheck: "close check",
    triggers: "triggers",
};

function fieldWord(key: string): string {
    return KEY_WORD[key] ?? key;
}

/** One value of an edit, short enough for a line. */
export function brief(value: unknown): string {
    if (value === null || value === undefined) {
        return "cleared";
    }

    if (typeof value === "string") {
        return value.length > 80 ? `${value.slice(0, 79)}…` : value;
    }

    if (Array.isArray(value)) {
        return value.length === 0 ? "none" : value.map((entry) => brief(entry)).join(", ");
    }

    if (typeof value === "object") {
        return Object.entries(value)
            .map(([key, entry]) => `${fieldWord(key)} ${brief(entry)}`)
            .join(", ");
    }

    return String(value);
}

const KIND_WORD: Record<RefKind, string> = {
    parent: "parent",
    member: "task",
    related: "related",
    "duplicate-of": "duplicate of",
    "recheck-of": "recheck of",
    "follow-up-of": "follow-up of",
    blocks: "blocker of",
    "spotted-in": "spotted in",
};

function kindWord(kind: string): string {
    return isOneOf(REF_KINDS, kind) ? KIND_WORD[kind] : kind;
}

/** One change of the log as a line of the activity feed. */
export interface ChangeLine {
    id: string;
    at: string;
    kind: string;
    actor: string;
    /** Completes the actor: "moved it from open to done". */
    title: string;
    meta?: string;
    /** Markdown to show in full: the text of a comment. */
    text?: string;
    tone?: "neutral" | "success" | "danger";
    initials: string;
    actorTitle?: string;
    /** The owner made it (from this page, another tab or the CLI): the feed shows it but does not announce it. */
    own: boolean;
    /** The lines a text change took out and put in, when the log holds the text before it. */
    diff?: TextDiff;
    /** The values this change replaced, which a person can put back. */
    restore?: { key: string; label: string; value: unknown }[];
    /**
     * The outside item a "paired" change names. A place that can show a link draws `PairedWords` with it where the
     * title would be; the title holds the same words as text.
     */
    pairing?: PairingFace;
}

function originNote(change: Change): string | undefined {
    if (change.origin.via === "connector") {
        return `from ${change.origin.id}`;
    }

    return change.origin.via === "legacy" ? "from the old store" : undefined;
}

function joined(...parts: (string | undefined)[]): string | undefined {
    const kept = parts.filter((part): part is string => part !== undefined && part.length > 0);
    return kept.length > 0 ? kept.join(" · ") : undefined;
}

export type Described = Omit<ChangeLine, "id" | "at" | "kind" | "actor" | "own" | "initials" | "actorTitle">;

/** What a line knows beyond its own change: the titles of other items, and each field's value before the change. */
export interface LineContext {
    titles?: ReadonlyMap<string, string>;
    /** A person or a session in words (its title, else its harness, with the short id); else the stored value. */
    names?: (who: string) => string;
    /** The value of each key this change set, as it was before; absent when the log does not hold it. */
    before?: Readonly<Record<string, unknown>>;
}

const TEXT_KEYS = new Set(["body", "acceptance"]);
const TITLE_CHARS = 60;

/** An item as a person reads it in a line: its title when known, else its ref. */
function named(ref: string, titles: ReadonlyMap<string, string> | undefined): string {
    const title = titles?.get(ref);
    return title === undefined ? ref : title.length > TITLE_CHARS ? `${title.slice(0, TITLE_CHARS - 1)}…` : title;
}

/**
 * An edit's keys as a person names them: the fields an edit set inside `fields` (the assignee, a due day) stand on their
 * own, so the line reads "changed assignee", not "changed fields". The triggers keep their own words (editMeta).
 */
function editEntries(set: Record<string, unknown>): [string, unknown][] {
    return Object.entries(set).flatMap(([key, value]): [string, unknown][] => {
        const inner = record(value);
        return key === "fields" && !Array.isArray(inner.triggers) && Object.keys(inner).length > 0
            ? Object.entries(inner)
            : [[key, value]];
    });
}

/** The fields that hold a person or a session. */
const PERSON_KEYS = new Set(["assignee", "for", "worker"]);

function editMeta(key: string, value: unknown, context: LineContext): string {
    if (PERSON_KEYS.has(key) && typeof value === "string" && value.length > 0) {
        return `${fieldWord(key)}: ${context.names?.(value) ?? value}`;
    }

    if ((key === "start" || key === "due") && typeof value === "string") {
        return `${fieldWord(key)}: ${formatDate(value, "day")}`;
    }

    if (TEXT_KEYS.has(key)) {
        const before = context.before !== undefined && key in context.before ? context.before[key] : undefined;
        return `${fieldWord(key)}: ${textChangeWords(typeof before === "string" ? before : undefined, value)}`;
    }

    if (key === "parent" && typeof value === "string") {
        return `parent: ${named(value, context.titles)}`;
    }

    // A trigger reads as its kind, target and event; its id and its time stay in the store.
    if (key === "fields" && Array.isArray(record(value).triggers)) {
        const words = Object.entries(record(value)).map(([inner, entry]) =>
            inner === "triggers" && Array.isArray(entry)
                ? `triggers ${entry.length === 0 ? "none" : entry.map(triggerWords).join(", ")}`
                : `${fieldWord(inner)} ${brief(entry)}`
        );
        return `${fieldWord(key)}: ${words.join(", ")}`;
    }

    return `${fieldWord(key)}: ${brief(value)}`;
}

function triggerWords(def: unknown): string {
    const p = record(def);
    return `${text(p.kind) ?? "?"} ${text(p.target) ?? "?"} · ${text(p.on) ?? "?"}`;
}

/**
 * One change in words: the one table the item's activity, the activity page and the watched list read, so a move
 * reads "finished it" and a new child "put it under <its parent's title>" on every screen.
 */
export function describeChange(change: { kind: string; payload: unknown }, context: LineContext = {}): Described {
    const p = record(change.payload);
    const to = text(p.to) ?? "?";
    const toName = named(to, context.titles);
    const kind = text(p.kind) ?? "";

    switch (change.kind) {
        case "created":
            return { title: `created it as ${text(p.type) ?? "an item"}`, meta: text(p.state) };
        case "edited": {
            const set = record(p.set);

            // Only an intake writes an origin: the fact came again, and its other names are kept with the first one.
            if (record(set.fields).origin !== undefined) {
                return { title: "found it again, under another name" };
            }

            const keys = Object.keys(set);
            const entries = editEntries(set);
            const diffKey = keys.find((key) => TEXT_KEYS.has(key));
            const before = diffKey === undefined ? undefined : context.before?.[diffKey];
            const after = diffKey === undefined ? undefined : set[diffKey];
            return {
                title:
                    entries.length > 0 ? `changed ${entries.map(([key]) => fieldWord(key)).join(", ")}` : "edited it",
                meta: joined(...entries.map(([key, value]) => editMeta(key, value, context))),
                ...(diffKey !== undefined && typeof before === "string"
                    ? { diff: textDiff(before, typeof after === "string" ? after : "") }
                    : {}),
                ...restoreOf(keys, context.before),
            };
        }
        case "moved":
            return {
                title: moveWords(text(p.from), to),
                meta: joined(text(p.why), proofWords(text(record(p.proof).text) ?? "") || undefined),
                tone: to === "done" ? "success" : to === "dropped" ? "danger" : undefined,
            };
        case "claimed":
            return { title: "claimed it" };
        case "released":
            return { title: "released it" };
        case "comment-edited":
            return { title: "edited a comment" };
        case "comment-deleted":
            return { title: "deleted a comment" };
        case "proof-edited": {
            // The text it replaced is one click away (the row opens to the change); an old row without it reads too.
            const after = typeof p.text === "string" ? p.text : "";
            return typeof p.previous === "string"
                ? {
                      title: "corrected the proof",
                      meta: textChangeWords(p.previous, after),
                      diff: textDiff(p.previous, after),
                  }
                : { title: "corrected the proof" };
        }
        case "commented": {
            const said = text(p.text) ?? "";
            return { title: "commented", meta: said.length > 140 ? `${said.slice(0, 139)}…` : said, text: said };
        }
        case "linked":
            return {
                title: kind === "parent" ? `put it under ${toName}` : `linked it as ${kindWord(kind)} ${toName}`,
            };
        case "unlinked":
            return {
                title:
                    kind === "parent" ? `took it out of ${toName}` : `removed the ${kindWord(kind)} link to ${toName}`,
            };
        case "pointed": {
            const pointer = record(p.pointer);
            return { title: `added ${pointerWords(text(pointer.kind))}`, meta: pointerPlace(text(pointer.target)) };
        }
        case "unpointed": {
            const pointer = record(p.pointer);
            return { title: `removed ${pointerWords(text(pointer.kind))}`, meta: pointerPlace(text(pointer.target)) };
        }
        case "logged": {
            const result = text(p.result) ?? "?";
            return {
                title: `logged an attempt: ${result}`,
                meta: joined(text(p.note), text(p.measured)),
                tone: result === "fixed" ? "success" : result === "failed" ? "danger" : undefined,
            };
        }
        case "delivered": {
            // The receipt's outcome repeats the verb when it went through; only another outcome is news.
            const outcome = text(record(p.receipt).outcome);
            return {
                title: text(p.key)?.startsWith(MENTION_KEY_PREFIX)
                    ? "told the worker it was mentioned"
                    : "told the worker it was reopened",
                meta: outcome === undefined || outcome === "delivered" ? undefined : outcome,
            };
        }
        case "paired": {
            const pairing = record(p.pairing);
            const connector = text(pairing.connector);
            // An empty key is a state of its own (the parent has no outside key yet), so it stays for the link words.
            const remoteKey = typeof pairing.remoteKey === "string" ? pairing.remoteKey : undefined;
            return {
                title: `${PAIRED_WORDS} ${connector ?? "?"} ${remoteKey ?? ""}`.trim(),
                ...(connector !== undefined && remoteKey !== undefined ? { pairing: { connector, remoteKey } } : {}),
            };
        }
        case "unpaired":
            return { title: `unpaired it from ${text(p.connector) ?? "?"}` };
        case "ranked":
            return { title: "moved it in the order" };
        case "reminded": {
            // A due day or an old wait the triggers run told the inbox about once (w_q6oyrv10, w_uaw57n2p).
            const reminder = text(p.reminder);
            return {
                title: `reminded: ${text(p.text) ?? "?"}`,
                meta: reminder === "due" ? "Due-day reminder" : reminder === "wait" ? "Old-wait nudge" : undefined,
            };
        }
        case "triggered":
            return {
                title: `fired a trigger: ${text(p.text) ?? text(p.event) ?? "?"}`,
                meta: text(p.url),
                tone: "success",
            };
        default:
            return { title: change.kind };
    }
}

/** The kinds whose command writes a state move in the same moment: a claim moves the item to active, a give-back to open. */
const MOVE_CAUSES: ReadonlySet<string> = new Set(["claimed", "released"]);

/** What `joinedMoves` compares of a change: its place in the journal, its moment, its item, who wrote it and its words. */
interface ActionKey {
    seq: number;
    ts: string;
    item: string;
    kind: string;
    who: string;
    words: string;
}

/**
 * The seqs of the moves that join the row of their claim, so one action reads as one row. A claim or a give-back writes
 * its own change and the state move it causes, in one moment with the next seq; the move says the same words again
 * ("claimed it"). A move with other words, by someone else or at another moment keeps its own row. The native History
 * reads the same rule (`WorkItemDetail.oneRowPerAction`).
 */
function joinedMoves(keys: readonly ActionKey[]): Set<number> {
    const bySeq = new Map(keys.map((key) => [key.seq, key]));
    const joined = new Set<number>();

    for (const key of keys) {
        const cause = bySeq.get(key.seq - 1);

        if (
            key.kind === "moved" &&
            cause !== undefined &&
            MOVE_CAUSES.has(cause.kind) &&
            cause.ts === key.ts &&
            cause.item === key.item &&
            cause.who === key.who &&
            cause.words === key.words
        ) {
            joined.add(key.seq);
        }
    }

    return joined;
}

/** An item's log with one row for one action (`joinedMoves`): the item's activity reads it. */
export function oneRowPerAction(log: readonly Change[]): Change[] {
    const joined = joinedMoves(
        log.map((change) => ({
            seq: change.seq,
            ts: change.ts,
            item: change.item,
            kind: change.kind,
            who: `${change.actor.kind}|${change.actor.harness}|${change.actor.sessionId ?? ""}`,
            words: describeChange(change).title,
        }))
    );
    return log.filter((change) => !joined.has(change.seq));
}

/** The changes feed with one row for one action (`joinedMoves`): the activity page and the watched list read it. */
export function feedRowPerAction(rows: readonly ChangeRow[]): ChangeRow[] {
    const joined = joinedMoves(
        rows.map((row) => ({
            seq: row.seq,
            ts: row.ts,
            item: row.item,
            kind: row.kind,
            who: `${row.actor}|${row.surface ?? ""}|${row.session ?? ""}`,
            words: describeChange({ kind: row.kind, payload: row.data }).title,
        }))
    );
    return rows.filter((row) => !joined.has(row.seq));
}

export function changeLine(change: Change, context: LineContext = {}): ChangeLine {
    const line = describeChange(change, context);
    const title = actorTitle(change.actor);
    return {
        id: String(change.seq),
        at: change.ts,
        kind: change.kind,
        actor: actorLabel(change.actor),
        own: change.actor.kind === "owner",
        initials: actorInitials(change.actor),
        ...(title !== undefined ? { actorTitle: title } : {}),
        ...line,
        meta: joined(originNote(change), line.meta),
    };
}

/** One reference as the panel lists it, from this item's side. */
export interface RefLine {
    kind: RefKind;
    /** The item at the other end. */
    other: string;
    slot?: string;
    /** The stored direction, which an unlink names. */
    from: string;
    to: string;
    /** Set for the kinds a person links by hand: only those can be removed here. */
    linkKind?: LinkKind;
}

export interface RefGroup {
    key: string;
    label: string;
    lines: RefLine[];
}

const OUT_LABEL: Record<RefKind, string> = {
    parent: "Parent",
    member: "Tasks",
    related: "Related",
    "duplicate-of": "Duplicate of",
    "recheck-of": "Recheck of",
    "follow-up-of": "Follow-up of",
    blocks: "Blocks",
    "spotted-in": "Spotted in",
};

const IN_LABEL: Record<RefKind, string> = {
    parent: "Children",
    member: "Task of",
    related: "Related",
    "duplicate-of": "Duplicates",
    "recheck-of": "Rechecked by",
    "follow-up-of": "Follow-ups",
    blocks: "Blocked by",
    "spotted-in": "Spotted here",
};

/**
 * The references by kind and direction. The parent, the children and the tasks of a handoff have their own places
 * in the panel, so they are left out here; "related" reads the same from both ends, so it is one group.
 */
export function groupRefs(refs: { out: readonly Reference[]; in: readonly Reference[] }): RefGroup[] {
    const groups = new Map<string, { group: RefGroup; order: number }>();
    const add = (ref: Reference, side: "out" | "in"): void => {
        if (ref.kind === "parent" || (ref.kind === "member" && side === "out")) {
            return;
        }

        const key = ref.kind === "related" ? "related" : `${side}:${ref.kind}`;
        const order = REF_KINDS.indexOf(ref.kind) * 2 + (side === "in" && ref.kind !== "related" ? 1 : 0);
        const entry = groups.get(key) ?? {
            group: { key, label: (side === "out" ? OUT_LABEL : IN_LABEL)[ref.kind], lines: [] },
            order,
        };
        entry.group.lines.push({
            kind: ref.kind,
            other: side === "out" ? ref.to : ref.from,
            from: ref.from,
            to: ref.to,
            ...(ref.slot !== undefined ? { slot: ref.slot } : {}),
            ...(isOneOf(LINK_KINDS, ref.kind) ? { linkKind: ref.kind } : {}),
        });
        groups.set(key, entry);
    };

    for (const ref of refs.out) {
        add(ref, "out");
    }

    for (const ref of refs.in) {
        add(ref, "in");
    }

    return [...groups.values()].sort((a, b) => a.order - b.order).map((entry) => entry.group);
}

/** The words of the kinds a person links by hand, for the add control. */
export const LINK_KIND_LABEL: Record<LinkKind, string> = {
    related: "Related to",
    "duplicate-of": "Duplicate of",
    "recheck-of": "Recheck of",
    "follow-up-of": "Follow-up of",
    blocks: "Blocks",
};

const POINTER_LABEL: Record<string, string> = {
    commit: "Commit",
    pr: "Pull request",
    "pull-request": "Pull request",
    attachment: "Attachment",
    todo: "Todo",
    "session-todo": "Session todo",
};

/** "a pull request", "an attachment", "a file": what a line of the history says was added or removed. */
function pointerWords(kind: string | undefined): string {
    const word = (POINTER_LABEL[kind ?? ""] ?? kind ?? "reference").toLowerCase();
    return `${/^[aeiou]/.test(word) ? "an" : "a"} ${word}`;
}

/** A file outside a repository by its name: its folder on this Mac says nothing, and the attachment row holds it. */
function pointerPlace(target: string | undefined): string | undefined {
    return target?.startsWith("/") ? (target.split("/").at(-1) ?? target) : target;
}

export interface PointerView {
    kind: string;
    label: string;
    target: string;
    href?: string;
    note?: string;
}

const WEB_ADDRESS = /^https?:\/\//;

/** A pointer as a line: a web address is a link, a commit shows its short hash. */
export function pointerView(pointer: Pointer): PointerView {
    const meta = pointer.meta ?? {};
    const href = WEB_ADDRESS.test(pointer.target) ? pointer.target : undefined;
    const attachment = pointer.kind === "attachment";
    const label =
        pointer.kind === "commit"
            ? shortSha(pointer.target)
            : attachment
              ? (meta.filename ?? pointer.target)
              : pointer.target;
    const note = meta.title ?? (attachment ? undefined : meta.filename);

    return {
        kind: POINTER_LABEL[pointer.kind] ?? pointer.kind,
        label,
        target: pointer.target,
        ...(href !== undefined ? { href } : {}),
        ...(note !== undefined ? { note } : {}),
    };
}

/**
 * The move that puts `ref` before or after `target` among the children in `order`, or null when the order would
 * not change.
 */
export function childMove(
    order: readonly string[],
    { ref, target, side }: { ref: string; target: string; side: "before" | "after" }
): { ref: string; before?: string; after?: string } | null {
    const from = order.indexOf(ref);

    if (from === -1 || ref === target || !order.includes(target)) {
        return null;
    }

    const rest = order.filter((entry) => entry !== ref);
    const landing = rest.indexOf(target) + (side === "after" ? 1 : 0);

    if (landing === from) {
        return null;
    }

    return side === "before" ? { ref, before: target } : { ref, after: target };
}

/** The tags after a person typed some, comma-separated, beside the ones the item has. */
export function addTags(tags: readonly string[], typed: string): string[] {
    return [...new Set([...tags, ...typedTags(typed)])];
}

const FIELD_LABEL: Record<string, string> = {
    where: "Where",
    why: "Why",
    userSees: "What a user sees",
    cost: "Cost",
    measured: "Measured",
    existedBefore: "Existed before",
    production: "In production",
    remind: "Reminders",
};

/**
 * The fields the panel shows in places of their own: the wait, the close check and the triggers (Waits.tsx), the
 * assignee (Properties), the outside blockers (Blockers) and the source line under the title (ItemPanel).
 */
const OWN_SECTION_FIELDS: ReadonlySet<string> = new Set([
    "waitingFor",
    "closeCheck",
    "triggers",
    "assignee",
    "blockers",
    "origin",
]);

/** The planning dates and the estimate have their own controls; these are the other fields, as words. */
export function fieldRows(fields: ItemFields): { key: string; label: string; value: string }[] {
    const rows: { key: string; label: string; value: string }[] = [];

    for (const [key, value] of Object.entries(fields)) {
        if (
            key === "start" ||
            key === "due" ||
            key === "estimate" ||
            OWN_SECTION_FIELDS.has(key) ||
            value === undefined
        ) {
            continue;
        }

        const shown =
            typeof value === "boolean"
                ? value
                    ? "Yes"
                    : "No"
                : Array.isArray(value)
                  ? value
                        .map((entry) => [text(record(entry).at), text(record(entry).label)].filter(Boolean).join(" "))
                        .join(", ")
                  : String(value);
        rows.push({ key, label: FIELD_LABEL[key] ?? key, value: shown });
    }

    return rows;
}

export interface Progress {
    closed: number;
    done: number;
    total: number;
    share: number;
}

/** How far the work below an item is: the closed ones of all, and the share for a bar. */
export function progressOf(
    rollup: { total: number; open: number; states: Partial<Record<string, number>> } | undefined
): Progress | null {
    if (rollup === undefined || rollup.total === 0) {
        return null;
    }

    const closed = rollup.total - rollup.open;
    return { closed, done: rollup.states.done ?? 0, total: rollup.total, share: closed / rollup.total };
}

/** The lines a text change took out and the lines it put in, in order. */
export interface TextDiff {
    removed: string[];
    added: string[];
}

/** Beyond this many line pairs the middle of two texts counts as replaced whole, so a diff never stalls a render. */
const DIFF_CELLS = 250_000;

/** A line diff of two texts: the common start and end are cut off, the middle is compared line by line. */
export function textDiff(before: string, after: string): TextDiff {
    const a = before.split("\n");
    const b = after.split("\n");
    let start = 0;

    while (start < a.length && start < b.length && a[start] === b[start]) {
        start++;
    }

    let endA = a.length;
    let endB = b.length;

    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
        endA--;
        endB--;
    }

    const midA = a.slice(start, endA);
    const midB = b.slice(start, endB);

    if (midA.length * midB.length > DIFF_CELLS) {
        return { removed: midA, added: midB };
    }

    // The longest common run of lines, then a walk that keeps it and reports the rest.
    const rows = midA.length + 1;
    const cols = midB.length + 1;
    const table = new Uint32Array(rows * cols);

    for (let i = midA.length - 1; i >= 0; i--) {
        for (let j = midB.length - 1; j >= 0; j--) {
            table[i * cols + j] =
                midA[i] === midB[j]
                    ? table[(i + 1) * cols + j + 1] + 1
                    : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
        }
    }

    const removed: string[] = [];
    const added: string[] = [];
    let i = 0;
    let j = 0;

    while (i < midA.length && j < midB.length) {
        if (midA[i] === midB[j]) {
            i++;
            j++;
        } else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) {
            removed.push(midA[i++]);
        } else {
            added.push(midB[j++]);
        }
    }

    removed.push(...midA.slice(i));
    added.push(...midB.slice(j));
    return { removed, added };
}

function lineCount(value: string): number {
    return value.length === 0 ? 0 : value.split("\n").length;
}

/** A text change in a few words: what the edit did, not the start of the new text. */
export function textChangeWords(before: string | undefined, after: unknown): string {
    if (after === null || after === undefined || after === "") {
        return "cleared";
    }

    const next = typeof after === "string" ? after : String(after);

    if (before === undefined) {
        const lines = lineCount(next);
        return `new text, ${lines} ${lines === 1 ? "line" : "lines"}`;
    }

    const diff = textDiff(before, next);
    const first = (diff.added.find((line) => line.trim().length > 0) ?? diff.removed[0] ?? "").trim();
    const counts = `+${diff.added.length}, -${diff.removed.length} ${diff.added.length + diff.removed.length === 1 ? "line" : "lines"}`;
    return first.length > 0 ? `${counts}: ${first.length > 60 ? `${first.slice(0, 59)}…` : first}` : counts;
}

/** The keys an edit can put back, with whether the store takes null for them. */
const RESTORABLE: Record<string, { nullable: boolean }> = {
    title: { nullable: false },
    type: { nullable: false },
    severity: { nullable: true },
    for: { nullable: false },
    body: { nullable: true },
    acceptance: { nullable: true },
    tags: { nullable: false },
    parent: { nullable: true },
    start: { nullable: true },
    due: { nullable: true },
    estimate: { nullable: true },
    where: { nullable: true },
    why: { nullable: true },
    userSees: { nullable: true },
    cost: { nullable: true },
    measured: { nullable: true },
    production: { nullable: true },
};

function restoreOf(
    keys: readonly string[],
    before: Readonly<Record<string, unknown>> | undefined
): Pick<ChangeLine, "restore"> {
    if (before === undefined) {
        return {};
    }

    const restore = keys.flatMap((key) => {
        const rule = RESTORABLE[key];

        if (rule === undefined || !Object.hasOwn(before, key)) {
            return [];
        }

        const value = before[key] ?? null;
        return value === null && !rule.nullable ? [] : [{ key, label: `Put back the ${fieldWord(key)}`, value }];
    });

    return restore.length > 0 ? { restore } : {};
}

/** The keys the created change states, read from its payload the way an edit names them. */
function createdValues(payload: Record<string, unknown>): Record<string, unknown> {
    const values: Record<string, unknown> = { parent: null };

    for (const key of ["title", "type", "tags", "severity", "for", "body", "acceptance"]) {
        if (Object.hasOwn(payload, key)) {
            values[key] = payload[key];
        }
    }

    // A created item names its tags and fields always; a field it leaves out was empty.
    for (const [key, value] of Object.entries(record(payload.fields))) {
        values[key] = value;
    }

    for (const key of ["start", "due", "estimate", "where", "why", "userSees", "cost", "measured", "production"]) {
        if (!Object.hasOwn(values, key) && Object.hasOwn(payload, "fields")) {
            values[key] = null;
        }
    }

    return values;
}

/**
 * For each edit of the log, the value every key it set had just before it. Only what the log itself states counts:
 * a key no earlier change named stays unknown, so the panel never offers to "put back" a value it invented.
 */
export function valuesBefore(log: readonly Change[]): Map<number, Record<string, unknown>> {
    const known: Record<string, unknown> = {};
    const result = new Map<number, Record<string, unknown>>();

    for (const change of [...log].sort((a, b) => a.seq - b.seq)) {
        const p = record(change.payload);

        if (change.kind === "created") {
            Object.assign(known, createdValues(p));
        } else if (change.kind === "linked" && p.kind === "parent") {
            known.parent = text(p.to) ?? null;
        } else if (change.kind === "unlinked" && p.kind === "parent") {
            known.parent = null;
        } else if (change.kind === "edited") {
            const set = record(p.set);
            const before: Record<string, unknown> = {};

            for (const key of Object.keys(set)) {
                if (Object.hasOwn(known, key)) {
                    before[key] = known[key];
                }
            }

            result.set(change.seq, before);
            Object.assign(known, set);
        }
    }

    return result;
}

/** The proof of a finished item: the newest move to fixed or done that carried one. */
export interface ProofView {
    text: string;
    commits: string[];
    ts: string;
    actor: string;
    state: string;
    /** An event outside ended the item (a merge), and no person said that it is done. */
    byEvent: boolean;
}

/** The Undo of an end by an event names the revision that the page shows, so a later finish by hand is not undone. */
export const eventUndoOf = ({ id, rev }: { id: string; rev: number }) => ({
    ref: id,
    why: "Undo: it is not done yet.",
    ifRev: rev,
});

export function proofOf(log: readonly Change[]): ProofView | null {
    const moves = [...log].sort((a, b) => b.seq - a.seq).filter((change) => change.kind === "moved");

    for (const change of moves) {
        const p = record(change.payload);
        const to = text(p.to);
        const proof = record(p.proof);
        const said = text(proof.text);

        if ((to === "fixed" || to === "done") && said !== undefined) {
            const commits = Array.isArray(proof.commits)
                ? proof.commits.filter((sha): sha is string => typeof sha === "string")
                : [];
            const byEvent = isEventProof(change.actor.kind, said);
            return { text: said, commits, ts: change.ts, actor: actorLabel(change.actor), state: to, byEvent };
        }
    }

    return null;
}

/** The one length a commit id shows at, in the proof, the pointers and the activity. */
export const SHA_CHARS = 10;

export function shortSha(sha: string): string {
    return sha.slice(0, SHA_CHARS);
}

/** The newest journal position the log holds; 0 for an empty log. */
export function maxSeq(log: readonly Change[]): number {
    return log.reduce((top, change) => Math.max(top, change.seq), 0);
}

/** What another session changed on the open item since the panel last looked. */
export interface RemoteNotice {
    actor: string;
    /** What changed, as words: "title", "tags", "state to done", "a comment". */
    what: string[];
    ts: string;
    /** Set when the change dropped it: the reason the other session gave. */
    dropped?: { why?: string };
}

export function remoteNotice(
    log: readonly Change[],
    afterSeq: number,
    isOwn: (request: string) => boolean
): RemoteNotice | null {
    const fresh = log
        .filter((change) => change.seq > afterSeq && (change.request === undefined || !isOwn(change.request)))
        .sort((a, b) => a.seq - b.seq);
    const last = fresh.at(-1);

    if (last === undefined) {
        return null;
    }

    const what = new Set<string>();
    let dropped: RemoteNotice["dropped"];

    for (const change of fresh) {
        const p = record(change.payload);

        if (change.kind === "edited") {
            for (const key of Object.keys(record(p.set))) {
                what.add(fieldWord(key));
            }
        } else if (change.kind === "moved") {
            const to = text(p.to) ?? "?";
            what.add(`state to ${to}`);
            dropped = to === "dropped" ? { ...(text(p.why) !== undefined ? { why: text(p.why) } : {}) } : undefined;
        } else if (change.kind === "commented") {
            what.add("a comment");
        } else if (change.kind === "linked" || change.kind === "unlinked") {
            what.add(p.kind === "parent" ? "parent" : "references");
        } else {
            what.add(change.kind);
        }
    }

    return {
        actor: actorLabel(last.actor),
        what: [...what],
        ts: last.ts,
        ...(dropped !== undefined ? { dropped } : {}),
    };
}

/**
 * Hours as a person types them: "1.5", "1.5h", "90m", "1h 30m". Empty clears (null); words it cannot read give
 * undefined.
 */
export function parseHours(typed: string): number | null | undefined {
    const words = typed.trim().toLowerCase().replace(",", ".");

    if (words.length === 0) {
        return null;
    }

    if (/^\d+(?:\.\d+)?$/.test(words)) {
        return Number(words);
    }

    // A unit is required once there are two numbers, so "90m" never reads as 9 hours and 0 minutes.
    const parts = words.match(/^(?:(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hours?))?\s*(?:(\d+)\s*(?:m|min|mins|minutes?))?$/);

    if (parts === null || (parts[1] === undefined && parts[2] === undefined)) {
        return undefined;
    }

    const hours = Number(parts[1] ?? 0) + Number(parts[2] ?? 0) / 60;
    return Number.isFinite(hours) ? Math.round(hours * 100) / 100 : undefined;
}

export function formatHours(hours: number): string {
    return `${Number.isInteger(hours) ? hours : Number(hours.toFixed(2))} h`;
}

/** The types a new child of this type usually is come first; a container type is last, and an epic never nests. */
const CHILD_FIRST: Partial<Record<ItemType, ItemType[]>> = {
    epic: ["feature", "task", "bug", "test"],
    feature: ["task", "bug", "test", "check"],
};
const CHILD_DEFAULT: ItemType[] = ["task", "bug", "test", "check", "todo"];

export function childTypes(parentType: string): ItemType[] {
    const first = (isOneOf(ITEM_TYPES, parentType) ? CHILD_FIRST[parentType] : undefined) ?? CHILD_DEFAULT;
    const rest = ITEM_TYPES.filter(
        (type) => !first.includes(type) && type !== "handoff" && type !== "epic" && type !== "feature"
    );
    const containers: ItemType[] = parentType === "epic" ? [] : ["feature", "epic"];
    return [...first, ...rest, ...containers.filter((type) => !first.includes(type))];
}

/**
 * Where a long path or address is cut in the middle: the head, which the row truncates, and the tail it always keeps
 * whole (the file name with its line, or the last characters), so the part a person looks for stays visible.
 */
export function middleSplit(text: string, tailChars = 28): [string, string] {
    if (text.length <= tailChars * 2) {
        return [text, ""];
    }

    const slash = text.lastIndexOf("/");
    const tail = slash > 0 && text.length - slash <= tailChars + 12 ? text.slice(slash) : text.slice(-tailChars);
    return [text.slice(0, text.length - tail.length), tail];
}

/** The narrowest side panel: one column of fields still fits beside its labels. */
export const DRAWER_MIN_WIDTH = 360;

/**
 * The side panel's width bounds in a window this wide (px): never under DRAWER_MIN_WIDTH, and the list beside it keeps
 * 480 px or 40% of the window, whichever is more, as long as the panel can still be 480 px.
 */
export function drawerBounds(viewport: number): { min: number; max: number } {
    const room = Math.round(Math.min(viewport * 0.6, viewport - 480));
    return { min: DRAWER_MIN_WIDTH, max: Math.max(480, room) };
}

/** A width the grip or the settings gave, held inside the bounds of this window. */
export function drawerWidth(raw: number, viewport: number): number {
    const { min, max } = drawerBounds(viewport);
    return Math.round(Math.min(max, Math.max(min, raw)));
}

/** The narrowest the whole detail gets on its own page and in the dialog. */
export const READING_MIN_WIDTH = 480;
/** The detail's width on its own page before the first drag: its 76rem column and the page's gutters. */
export const PAGE_READING_WIDTH = 1280;
/** The room between the dialog and the window's edge: the kit's --sp-6. */
const DIALOG_INSET = 24;

/** The widest the dialog's column gets: the window, less the dialog's insets and its own padding and border. */
export function dialogReadingMax(layer: number, chrome: number): number {
    return Math.max(READING_MIN_WIDTH, Math.round(layer - 2 * DIALOG_INSET - chrome));
}

/** The narrowest side column of the two columns of a page or a dialog. */
export const ASIDE_MIN_WIDTH = 224;
/** The main column keeps 24rem beside the side column, and the 2.5rem gap between them stays. */
const MAIN_MIN_WIDTH = 384;
const SPLIT_GAP = 40;

/** The side column's width bounds in two columns this wide (px). */
export function asideBounds(container: number): { min: number; max: number } {
    return { min: ASIDE_MIN_WIDTH, max: Math.max(ASIDE_MIN_WIDTH, Math.round(container - SPLIT_GAP - MAIN_MIN_WIDTH)) };
}

/** The side column's width before the first drag: its 20rem (styles.css, `.work-item-split`). */
export const ASIDE_DEFAULT_WIDTH = 320;

/**
 * What the grip between the two columns says and lets move: the side column as measured, within the bounds of the
 * two columns' width. Before the columns are measured (the first paint), or while they stand as one column (the side
 * column measures 0), it is the saved width or the default, with no room to move.
 */
export function splitGripModel(
    measured: { aside: number; container: number } | null,
    saved: number | null
): { value: number; min: number; max: number } {
    if (measured === null || measured.aside === 0) {
        const value = saved ?? ASIDE_DEFAULT_WIDTH;
        return { value, min: Math.min(ASIDE_MIN_WIDTH, value), max: Math.max(ASIDE_MIN_WIDTH, value) };
    }

    return { value: measured.aside, ...asideBounds(measured.container) };
}

/** The blocker count of one item as the newest of the held outlines says it; undefined when none can say. */
export function newestBlockedBy(
    held: { data?: { nodes: OutlineNode[] }; updatedAt: number; stale: boolean }[],
    ref: string
): number | undefined {
    let best: { at: number; count: number } | undefined;

    for (const { data, updatedAt, stale } of held) {
        const node = stale ? undefined : data?.nodes.find((entry) => entry.ref === ref && entry.via !== "member");

        if (node !== undefined && (best === undefined || updatedAt > best.at)) {
            best = { at: updatedAt, count: node.blockedBy };
        }
    }

    return best?.count;
}

/**
 * The open blockers of the item as an outline a view shows now says them (the grid's, the board's, the timeline's). One
 * that nothing watches is not read again and can be long out of date. The control's own read never counts: it runs only
 * while no other outline answers, so its answer would turn it off, take the count away and turn it on again, without end.
 */
export function loadedBlockedBy(client: QueryClient, ref: string, own: QueryKey): number | undefined {
    const ownHash = hashKey(own);
    const shown = client.getQueryCache().findAll({
        queryKey: workKeys.of("outline"),
        type: "active",
        predicate: (query) => query.queryHash !== ownHash,
    });

    return newestBlockedBy(
        shown.map((query) => ({
            data: client.getQueryData<OutlineResult>(query.queryKey),
            updatedAt: query.state.dataUpdatedAt,
            stale: query.state.isInvalidated,
        })),
        ref
    );
}

/**
 * The first `max` differing lines of a two-sided preview. Each side keeps its half of the room, and a short side
 * leaves the rest to the other, so a long stored text never hides the draft.
 */
export function previewSides(
    removed: string[],
    added: string[],
    max: number
): { removed: string[]; added: string[]; more: number } {
    const theirs = Math.min(removed.length, Math.max(Math.ceil(max / 2), max - added.length));
    const mine = Math.min(added.length, max - theirs);

    return {
        removed: removed.slice(0, theirs),
        added: added.slice(0, mine),
        more: removed.length - theirs + added.length - mine,
    };
}
