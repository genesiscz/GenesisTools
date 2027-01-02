/**
 * The words of an item's wait, its triggers and its close check as plain data (spec WorkWaitsTriggers P6), so the
 * item panel, the grid cell and their tests read one set of rules. Nothing here writes.
 */
import { daysSince } from "@app/work/ui/features/grid/rows";
import { formatDate } from "@app/work/ui/lib/dates";
import type { WaitingRow } from "@genesiscz/utils/work/model/item";
import { WAIT_KINDS, type WaitKind } from "@genesiscz/utils/work/model/vocab";
import type {
    TriggerCheckState,
    TriggerDef,
    TriggerEffect,
    TriggerEventSpec,
} from "@genesiscz/utils/work/triggers/types";

/** What a wait waits for, as a person reads it. */
export const WAIT_KIND_LABEL: Record<WaitKind, string> = {
    answer: "An answer",
    review: "A review",
    decision: "A decision",
    merge: "A merge",
    deploy: "A deploy",
    other: "Something else",
};

/** One wait in the list of a person: "A review since Dec 28, 5 days". */
export function waitLine(
    { what, since, days, unaccepted }: { what: WaitKind; since: string; days: number; unaccepted?: boolean },
    now: Date = new Date()
): string {
    const begun = `since ${formatDate(since, "day", now)}`;
    return [
        what === "other" ? begun : `${WAIT_KIND_LABEL[what]} ${begun}`,
        days === 0 ? null : days === 1 ? "1 day" : `${days} days`,
        unaccepted ? "not accepted yet" : null,
    ]
        .filter((part) => part !== null)
        .join(", ");
}

export const WAIT_KIND_OPTIONS = WAIT_KINDS.map((kind) => ({ value: kind, label: WAIT_KIND_LABEL[kind] }));

export function waitKindOf(value: string): WaitKind | undefined {
    return WAIT_KINDS.find((kind) => kind === value);
}

/** How long a wait runs, as the grid counts a state's age: "today", "3 d". */
export function waitAge(since: string, now: Date = new Date()): string {
    const days = daysSince(since, now);
    return days === 0 ? "today" : `${days} d`;
}

export { waitsForOwner } from "@genesiscz/utils/work/model/wait";

/** A wait in a grid cell: "UX · answer". */
export function waitShort(wait: Pick<WaitingRow, "who" | "what">): string {
    return `${wait.who} · ${wait.what}`;
}

/** A wait as a sentence for a tooltip and a screen reader: "Waits for UX: an answer, since 4 Dec 2026". */
export function waitSaid(wait: Pick<WaitingRow, "who" | "what" | "since">): string {
    return `Waits for ${wait.who}: ${WAIT_KIND_LABEL[wait.what].toLowerCase()}, since ${formatDate(wait.since, "day")}`;
}

/** A trigger kind as the triggers read names it: enough to name an event. */
export interface TriggerKindView {
    id: string;
    label: string;
    events: readonly TriggerEventSpec[];
}

/** The event of a trigger in the kind's own words, with its argument: "approved by alice", "reaches the state Done". */
export function triggerEventWords(
    def: Pick<TriggerDef, "kind" | "on" | "arg">,
    kinds: readonly TriggerKindView[]
): string {
    const spec = kinds.find((entry) => entry.id === def.kind)?.events.find((event) => event.id === def.on);
    const label = spec?.label ?? def.on;

    if (def.arg === undefined) {
        return label;
    }

    return spec?.arg === "user" ? `${label} by ${def.arg}` : `${label} ${def.arg}`;
}

/** What a firing does to the item. */
export const EFFECT_LABEL: Record<TriggerEffect, string> = {
    ready: "Clears the wait",
    note: "Only tells the inbox",
    finish: "Ends the item, with the event as its proof",
};

/** The last check of a trigger in words: not yet, when it ran and when the next one is due, or why it failed. */
export function triggerCheckWords(state: TriggerCheckState | undefined): { text: string; failing: boolean } {
    if (state === undefined || (state.lastCheckTs === null && state.failures === 0)) {
        return { text: "Not checked yet", failing: false };
    }

    const next = state.nextCheckTs === null ? "" : `; next ${formatDate(state.nextCheckTs, "dayTime")}`;

    if (state.failures > 0) {
        const times = state.failures === 1 ? "once" : `${state.failures} times`;
        return { text: `Failed ${times}: ${state.lastError ?? "no reason given"}${next}`, failing: true };
    }

    return { text: `Checked ${formatDate(state.lastCheckTs ?? "", "dayTime")}${next}`, failing: false };
}

/** The day a snooze ends, in the dashboard's date words; a snooze to a time keeps its time. */
export function snoozeDay(until: string): string {
    return formatDate(until, until.includes("T") ? "dayTime" : "day");
}

/** The kinds an address names by its shape; the store still decides, and refuses a kind that cannot read it. */
const KIND_SHAPES: readonly { kind: string; shape: RegExp }[] = [
    { kind: "gitlab-mr", shape: /\/-\/merge_requests\/\d+|^[\w.-]+(?:\/[\w.-]+)+!\d+$/ },
    { kind: "github-pr", shape: /github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+|^[\w.-]+\/[\w.-]+#\d+$/ },
    { kind: "ado-item", shape: /_workitems\/edit\/\d+|^\d+$/ },
    { kind: "date", shape: /^\d{4}-\d{2}-\d{2}/ },
];

/** The kind an address most likely belongs to, so the add form offers its events before the store reads it. */
export function kindOfTarget(target: string, kinds: readonly TriggerKindView[]): TriggerKindView | undefined {
    const text = target.trim();
    const found = KIND_SHAPES.find((entry) => entry.shape.test(text));
    return found === undefined ? undefined : kinds.find((kind) => kind.id === found.kind);
}

/** The add form of a trigger. An empty kind leaves it to the store: the kind that reads the target, its first event. */
export interface TriggerForm {
    kind: string;
    target: string;
    on: string;
    arg: string;
    effect: TriggerEffect;
}

export interface TriggerCall {
    ref: string;
    target: string;
    kind?: string;
    on?: string;
    arg?: string;
    effect: TriggerEffect;
}

/** The trigger call of the add form, or the words that say what is missing. */
export function triggerCall(ref: string, form: TriggerForm): TriggerCall | { error: string } {
    const target = form.target.trim();

    if (target.length === 0) {
        return { error: "Write what to watch: an MR or PR address, an ADO work item, or a day." };
    }

    const kind = form.kind.trim();
    const on = form.on.trim();
    const arg = form.arg.trim();
    return {
        ref,
        target,
        ...(kind.length > 0 ? { kind } : {}),
        // Without a kind the store picks the event too: the first of the kind that reads the target.
        ...(kind.length > 0 && on.length > 0 ? { on } : {}),
        ...(arg.length > 0 ? { arg } : {}),
        effect: form.effect,
    };
}
