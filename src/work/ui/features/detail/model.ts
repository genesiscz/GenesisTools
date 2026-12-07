/**
 * The pure part of the item detail: which verbs a state allows, how one change of the log reads, how the references
 * group, and where a dragged child lands. The panel draws these; nothing here reads the store.
 */
import type { StateVerb } from "@app/work/ui/lib/hooks";
import type { Change } from "@genesiscz/utils/work/model/change";
import type { Actor, ItemFields, Pointer, Reference } from "@genesiscz/utils/work/model/item";
import { isOneOf, LINK_KINDS, type LinkKind, REF_KINDS, type RefKind } from "@genesiscz/utils/work/model/vocab";

/**
 * The states each verb starts from. A copy of the store's TRANSITIONS (src/utils/work/store/decide.ts), because the
 * browser must not load the store. The store still judges every write, so a stale copy shows a refusal, never a
 * wrong state.
 */
const VERB_FROM: Record<StateVerb, readonly string[]> = {
    accept: ["spotted"],
    claim: ["open", "reopened"],
    release: ["active"],
    finish: ["spotted", "open", "active", "reopened"],
    drop: ["spotted", "open", "active", "reopened"],
    reopen: ["done", "dropped"],
};

export const VERB_ORDER: readonly StateVerb[] = ["accept", "claim", "release", "finish", "drop", "reopen"];

/** The verbs the state of an item allows, in the order the control shows them. */
export function allowedVerbs(state: string): StateVerb[] {
    return VERB_ORDER.filter((verb) => VERB_FROM[verb].includes(state));
}

type Who = Pick<Actor, "kind" | "harness" | "sessionId" | "sessionTitle">;

/** Who wrote a change or holds an item, in a few words. */
export function actorLabel(actor: Who): string {
    if (actor.kind === "owner") {
        return actor.harness.length > 0 ? `Owner · ${actor.harness}` : "Owner";
    }

    if (actor.kind === "legacy") {
        return "The old store";
    }

    if (actor.kind === "connector") {
        return `Connector ${actor.harness}`;
    }

    const session = actor.sessionTitle ?? (actor.sessionId ? actor.sessionId.slice(0, 8) : "unknown session");
    return `${actor.harness} · ${session}`;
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
    userSees: "user sees",
    existedBefore: "existed before",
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

type Described = Omit<ChangeLine, "id" | "at" | "kind" | "actor">;

function describe(change: Change): Described {
    const p = record(change.payload);
    const to = text(p.to) ?? "?";
    const kind = text(p.kind) ?? "";

    switch (change.kind) {
        case "created":
            return { title: `created it as ${text(p.type) ?? "an item"}`, meta: text(p.state) };
        case "edited": {
            const set = record(p.set);
            const keys = Object.keys(set);
            return {
                title: keys.length > 0 ? `changed ${keys.map(fieldWord).join(", ")}` : "edited it",
                meta: joined(...keys.map((key) => `${fieldWord(key)}: ${brief(set[key])}`)),
            };
        }
        case "moved":
            return {
                title: `moved it from ${text(p.from) ?? "?"} to ${to}`,
                meta: joined(text(p.why), text(record(p.proof).text)),
                tone: to === "done" ? "success" : to === "dropped" ? "danger" : undefined,
            };
        case "claimed":
            return { title: "claimed it" };
        case "released":
            return { title: "released it" };
        case "commented": {
            const said = text(p.text) ?? "";
            return { title: "commented", meta: said.length > 140 ? `${said.slice(0, 139)}…` : said, text: said };
        }
        case "linked":
            return { title: kind === "parent" ? `put it under ${to}` : `linked it as ${kindWord(kind)} ${to}` };
        case "unlinked":
            return {
                title: kind === "parent" ? `took it out of ${to}` : `removed the ${kindWord(kind)} link to ${to}`,
            };
        case "pointed": {
            const pointer = record(p.pointer);
            return { title: `added a ${text(pointer.kind) ?? ""} pointer`, meta: text(pointer.target) };
        }
        case "logged": {
            const result = text(p.result) ?? "?";
            return {
                title: `logged an attempt: ${result}`,
                meta: joined(text(p.note), text(p.measured)),
                tone: result === "fixed" ? "success" : result === "failed" ? "danger" : undefined,
            };
        }
        case "delivered":
            return { title: "delivered the reopen notice", meta: text(record(p.receipt).outcome) };
        case "paired": {
            const pairing = record(p.pairing);
            return {
                title: `paired it with ${text(pairing.connector) ?? "?"} ${text(pairing.remoteKey) ?? ""}`.trim(),
            };
        }
        case "unpaired":
            return { title: `unpaired it from ${text(p.connector) ?? "?"}` };
        case "ranked":
            return { title: "moved it in the order" };
        default:
            return { title: change.kind };
    }
}

export function changeLine(change: Change): ChangeLine {
    const line = describe(change);
    return {
        id: String(change.seq),
        at: change.ts,
        kind: change.kind,
        actor: actorLabel(change.actor),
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
            ? pointer.target.slice(0, 10)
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
    ref: string,
    target: string,
    side: "before" | "after"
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
    const more = typed
        .split(",")
        .map((tag) => tag.trim())
        .filter((tag) => tag.length > 0);
    return [...new Set([...tags, ...more])];
}

const FIELD_LABEL: Record<string, string> = {
    where: "Where",
    why: "Why",
    userSees: "A user sees",
    cost: "Cost",
    measured: "Measured",
    existedBefore: "Existed before",
    production: "In production",
    remind: "Reminders",
};

/** The planning dates and the estimate have their own controls; these are the other fields, as words. */
export function fieldRows(fields: ItemFields): { key: string; label: string; value: string }[] {
    const rows: { key: string; label: string; value: string }[] = [];

    for (const [key, value] of Object.entries(fields)) {
        if (key === "start" || key === "due" || key === "estimate" || value === undefined) {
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
