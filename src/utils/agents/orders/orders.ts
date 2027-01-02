import { basename } from "node:path";
import { parseUntil, startOfDay } from "@genesiscz/utils/date";
import { claudeOrdersCommand } from "@genesiscz/utils/genesis-tools/tools/ai";

/**
 * Standing orders: what the user told one agent and wants every agent in a scope to follow until a date. An order is
 * pulled, never pushed: a session reads the ones for it at its own next prompt, start or compaction, and a subagent when
 * it starts. Nothing is sent to a running agent.
 */
export const ORDER_SCOPES = ["session", "project", "everywhere"] as const;
export type OrderScopeName = (typeof ORDER_SCOPES)[number];

/** Who follows it: one session with its subagents, every session of one repository, or every session on this machine. */
export type OrderScope =
    | { kind: "session"; sessionId: string }
    | { kind: "project"; root: string }
    | { kind: "everywhere" };

/** The user's own words behind an order, as they stand in a message of theirs. */
export interface OrderWords {
    quote: string;
    sessionId: string;
    /** When they wrote it, when the harness keeps the time. */
    at?: string;
}

export interface StandingOrder {
    id: string;
    /** The order as an agent reads it: one instruction. */
    text: string;
    scope: OrderScope;
    /** A proposal reaches nobody until the user confirms it. */
    state: "proposed" | "active" | "ended";
    createdAt: string;
    /** When the terms (the end) were last set. A yes to them is newer than this; absent: `createdAt`. */
    termsAt?: string;
    /** Every order ends. */
    until: string;
    /** Absent for one that a person typed in a terminal, and for a proposal without words of theirs. */
    words?: OrderWords;
}

/** Who asks for its orders. */
export interface OrderReader {
    sessionId: string;
    /** The main checkout of the reader's repository, so every worktree of it counts as one project. */
    project: string | null;
    now: Date;
}

export const MAX_ORDER_CHARS = 300;
const DAY_MS = 86_400_000;
export const DEFAULT_ORDER_DAYS = 7;
export const MAX_ORDER_DAYS = 90;
/** One message never carries more than this many: a longer list is not read, it is skipped. */
const MAX_SHOWN = 12;

function reaches(scope: OrderScope, reader: OrderReader): boolean {
    switch (scope.kind) {
        case "session":
            return scope.sessionId === reader.sessionId;
        case "project":
            return scope.root === reader.project;
        case "everywhere":
            return true;
    }
}

/** The orders in force for a reader, oldest first. */
export function ordersFor(orders: readonly StandingOrder[], reader: OrderReader): StandingOrder[] {
    return orders
        .filter(
            (order) =>
                order.state === "active" &&
                Date.parse(order.until) > reader.now.getTime() &&
                reaches(order.scope, reader)
        )
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function endOfDay(from: Date, days: number): Date {
    const day = startOfDay(from);
    day.setDate(day.getDate() + days + 1);
    return new Date(day.getTime() - 1);
}

/** `7d`, `12h`, `2w`, `today`, `tomorrow`, `friday` (the next one, today included), or an ISO day or time. */
export function orderEnd(value: string | undefined, now: Date): Date {
    const text = value?.trim().toLowerCase() || `${DEFAULT_ORDER_DAYS}d`;
    const span = /^(\d{1,4})\s*([hdw])$/.exec(text);
    const weekday = WEEKDAYS.findIndex((day) => day === text || (text.length === 3 && day.startsWith(text)));
    let end: Date | null;

    if (span) {
        const hours = Number(span[1]) * { h: 1, d: 24, w: 168 }[span[2] as "h" | "d" | "w"];
        end = new Date(now.getTime() + hours * 3_600_000);
    } else if (text === "today" || text === "tomorrow") {
        end = endOfDay(now, text === "today" ? 0 : 1);
    } else if (weekday >= 0) {
        end = endOfDay(now, (weekday - now.getDay() + 7) % 7);
    } else {
        end = parseUntil(value, now);
    }

    if (!end) {
        throw new Error(`Cannot read the end "${value}". Use 7d, 12h, 2w, today, tomorrow, friday or 2030-01-31.`);
    }

    if (end.getTime() <= now.getTime()) {
        throw new Error(`The end "${value}" is in the past.`);
    }

    if (end.getTime() - now.getTime() > MAX_ORDER_DAYS * DAY_MS) {
        throw new Error(`An order ends within ${MAX_ORDER_DAYS} days. A rule for longer belongs in AGENTS.md.`);
    }

    return end;
}

/** The state as a list shows it: one that ran out is no longer in force, whatever is stored. */
export function orderStatus(order: StandingOrder, now: Date): "in force" | "proposed" | "expired" | "ended" {
    if (order.state === "ended") {
        return "ended";
    }

    if (Date.parse(order.until) <= now.getTime()) {
        return "expired";
    }

    return order.state === "active" ? "in force" : "proposed";
}

/** "Fri 9 Jan 23:59" in the machine's own time. */
export function orderDate(iso: string): string {
    const at = new Date(iso);
    const day = at.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }).replace(",", "");
    return `${day} ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

export function scopeWords(scope: OrderScope): string {
    switch (scope.kind) {
        case "session":
            return "the subagents of this session";
        case "project":
            return `every session in ${basename(scope.root)}`;
        case "everywhere":
            return "every session on this machine";
    }
}

/** What an agent reads. `fresh`: a running session gets only the ones it has not seen. Null when there are none. */
export function deliveryText(orders: readonly StandingOrder[], options: { fresh: boolean }): string | null {
    if (orders.length === 0) {
        return null;
    }

    const shown = orders.slice(-MAX_SHOWN);
    const head = options.fresh
        ? "[standing-orders] The user gave new orders for every agent in this scope. Follow them from now on."
        : "[standing-orders] The user's orders in force. They stand above a skill and above your brief; what the user writes to you later stands above them.";

    return [
        head,
        ...shown.map((order) => `- ${order.text} (until ${orderDate(order.until)}, ${order.id})`),
        ...(orders.length > shown.length
            ? [`- and ${orders.length - shown.length} older ones: ${claudeOrdersCommand()}`]
            : []),
    ].join("\n");
}

/** What a running session reads when the end of an order that it holds was changed. Null when there are none. */
export function renewedText(orders: readonly StandingOrder[]): string | null {
    if (orders.length === 0) {
        return null;
    }

    return [
        "[standing-orders] The user changed the end of these orders:",
        ...orders.map((order) => `- ${order.text} (now until ${orderDate(order.until)}, ${order.id})`),
    ].join("\n");
}

/** What a session reads about orders that it holds and that are over. An id whose row is gone stands alone. */
export function overText(orders: ReadonlyArray<Pick<StandingOrder, "id"> & { text?: string }>): string | null {
    if (orders.length === 0) {
        return null;
    }

    return [
        "[standing-orders] These orders are no longer in force. Do not follow them any more:",
        ...orders.map((order) => (order.text ? `- ${order.text} (${order.id})` : `- ${order.id}`)),
    ].join("\n");
}
