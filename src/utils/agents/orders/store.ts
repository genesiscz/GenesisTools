import { readFileSync } from "node:fs";
import { isJsonObject, SafeJSON } from "@genesiscz/utils/json";
import type { JsonDocument } from "@genesiscz/utils/storage/locked-document";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import type { OrderScope, OrderWords, StandingOrder } from "./orders";

const VERSION = 1;
/** An order that ended stays this long, so `list --all` and a later measurement can see it. */
const KEEP_ENDED_MS = 60 * 86_400_000;

export interface OrdersFile {
    version: typeof VERSION;
    orders: StandingOrder[];
    /** Stored rows that this version cannot read. A write puts them back as they are. */
    unread: unknown[];
}

export function ordersPath(): string {
    return toolDataDir("agents", "orders.json");
}

function scopeOf(value: unknown): OrderScope | null {
    if (!isJsonObject(value)) {
        return null;
    }

    if (value.kind === "session" && typeof value.sessionId === "string") {
        return { kind: "session", sessionId: value.sessionId };
    }

    if (value.kind === "project" && typeof value.root === "string") {
        return { kind: "project", root: value.root };
    }

    return value.kind === "everywhere" ? { kind: "everywhere" } : null;
}

function wordsOf(value: unknown): OrderWords | undefined {
    return isJsonObject(value) && typeof value.quote === "string" && typeof value.sessionId === "string"
        ? {
              quote: value.quote,
              sessionId: value.sessionId,
              ...(typeof value.at === "string" ? { at: value.at } : {}),
          }
        : undefined;
}

/** A row that is not an order reads as none: an unknown scope must never read as "everywhere". */
function orderOf(value: unknown): StandingOrder[] {
    if (!isJsonObject(value)) {
        return [];
    }

    const { id, text, state, createdAt, termsAt, until } = value;
    const scope = scopeOf(value.scope);
    const words = wordsOf(value.words);

    if (
        typeof id !== "string" ||
        typeof text !== "string" ||
        typeof createdAt !== "string" ||
        typeof until !== "string" ||
        !scope ||
        (state !== "proposed" && state !== "active" && state !== "ended")
    ) {
        return [];
    }

    return [
        {
            id,
            text,
            scope,
            state,
            createdAt,
            ...(typeof termsAt === "string" ? { termsAt } : {}),
            until,
            ...(words ? { words } : {}),
        },
    ];
}

export function decodeOrders(raw: unknown): OrdersFile {
    if (!isJsonObject(raw) || !Array.isArray(raw.orders)) {
        throw new Error("orders.json holds no list of orders");
    }

    const orders: StandingOrder[] = [];
    const unread: unknown[] = [];

    for (const row of raw.orders) {
        const read = orderOf(row);

        if (read.length > 0) {
            orders.push(...read);
        } else {
            unread.push(row);
        }
    }

    return { version: VERSION, orders, unread };
}

/** Every stored order. No file is no order; a broken file throws. Light: a hook reads it at every prompt. */
export function readOrders(path = ordersPath()): StandingOrder[] {
    let text: string;

    try {
        text = readFileSync(path, "utf8");
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            return [];
        }

        throw err;
    }

    return decodeOrders(SafeJSON.parse(text)).orders;
}

/** Loaded for a write only: the locked writer pulls in the logger, which the hooks' read path must not pay. */
async function document(path: string): Promise<JsonDocument<OrdersFile>> {
    const { jsonDocument } = await import("@genesiscz/utils/storage/locked-document");
    return jsonDocument<OrdersFile>({
        path,
        empty: () => ({ version: VERSION, orders: [], unread: [] }),
        decode: decodeOrders,
        encode: ({ version, orders, unread }) => SafeJSON.stringify({ version, orders: [...orders, ...unread] }),
        onUnreadable: "refuse",
    });
}

/** Changes the orders under the file's lock, and drops the ones that ended long ago. */
export async function changeOrders<R>(
    change: (orders: StandingOrder[]) => R,
    options: { now?: Date; path?: string } = {}
): Promise<R> {
    const now = (options.now ?? new Date()).getTime();

    return (await document(options.path ?? ordersPath())).mutate((file) => {
        const result = change(file.orders);
        file.orders = file.orders.filter((order) => now - Date.parse(order.until) < KEEP_ENDED_MS);
        return result;
    });
}
