import { type OrderHint, orderHints } from "@genesiscz/utils/agents/orders/detect";
import {
    deliveryText,
    ordersFor,
    overText,
    renewedText,
    type StandingOrder,
} from "@genesiscz/utils/agents/orders/orders";
import { readOrders } from "@genesiscz/utils/agents/orders/store";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { mainCheckoutOf } from "@genesiscz/utils/git/repo-root";
import type { OrdersConfig } from "./sections/orders";

/** The orders a session was told about, and the end that each one had then. */
export interface SeenOrders {
    told: string[];
    ends: Record<string, string>;
}

export interface OrderDelivery {
    text: string | null;
    /** What the session holds after this text. */
    seen: SeenOrders;
}

interface Reader {
    sessionId: string;
    cwd: string;
    now?: Date;
    orders?: readonly StandingOrder[];
    /** What the session was told before; absent for a new context. */
    seen?: SeenOrders;
}

/** The orders in force for a reader, and what of its earlier ones is over. */
function view({ sessionId, cwd, now = new Date(), orders = readOrders(), seen }: Reader) {
    const inForce = orders.length > 0 ? ordersFor(orders, { sessionId, project: mainCheckoutOf(cwd), now }) : [];
    const told = seen?.told ?? [];
    const running = (order: StandingOrder): boolean =>
        order.state === "active" && Date.parse(order.until) > now.getTime();
    const over = told
        .filter((id) => !orders.some((order) => order.id === id && running(order)))
        .map((id) => orders.find((order) => order.id === id) ?? { id });
    // One of another project is kept while the session works elsewhere, so its end is still told.
    const held = [
        ...inForce,
        ...orders.filter((order) => told.includes(order.id) && running(order) && !inForce.includes(order)),
    ];
    const after: SeenOrders = {
        told: held.map((order) => order.id),
        ends: Object.fromEntries(held.map((order) => [order.id, order.until])),
    };

    return { inForce, over, after };
}

/**
 * Every order in force: for a session whose context is new or was compacted, and for a new subagent. A context that
 * still holds an order which is over is told so.
 */
export function allOrders(reader: Reader): OrderDelivery {
    const { inForce, over, after } = view(reader);
    const text = [deliveryText(inForce, { fresh: false }), overText(over)].filter(Boolean).join("\n\n");

    return { text: text || null, seen: after };
}

/** What a running session has not heard: new orders, changed ends, and orders that are over. */
export function newOrders(reader: Reader & { seen: SeenOrders }): OrderDelivery {
    const { inForce, over, after } = view(reader);
    const { told, ends } = reader.seen;
    const others = inForce.filter((order) => order.words?.sessionId !== reader.sessionId);
    const fresh = others.filter((order) => !told.includes(order.id));
    const renewed = others.filter(
        (order) => told.includes(order.id) && ends[order.id] !== undefined && ends[order.id] !== order.until
    );
    const text = [deliveryText(fresh, { fresh: true }), renewedText(renewed), overText(over)]
        .filter(Boolean)
        .join("\n\n");

    return { text: text || null, seen: after };
}

/** Whether two records of what a session holds differ, so the new one is worth a write. */
export function seenChanged(before: SeenOrders, after: SeenOrders): boolean {
    return (
        before.told.length !== after.told.length ||
        after.told.some((id) => !before.told.includes(id) || before.ends[id] !== after.ends[id])
    );
}

/** What the agent reads about sentences that may be a standing order. It judges them; nothing is stored here. */
export function hintText(hints: readonly OrderHint[]): string | null {
    if (hints.length === 0) {
        return null;
    }

    const add = toolCommand("claude orders add");

    return [
        "[standing-orders] This message may hold an order for more than this task, or for other agents:",
        ...hints.map((hint) => `- "${hint.sentence}"`),
        "Most such sentences are about the task at hand. Then do nothing with this note and do not mention it.",
        `The user clearly wants agents to keep following it: run ${add} "<the order in one sentence>" --quote "<their exact words>" [--for project|everywhere] [--until <when>]. Without --for it reaches this session's subagents only. Copy the warning line it prints into your reply.`,
        "You are not sure that it should last, or whom it should reach: add --propose, and ask the user in your reply. A proposal reaches nobody before their yes.",
        "Do not message other agents about it: each one gets the order by itself. The exception is a subagent of yours whose work right now breaks the order.",
    ].join("\n");
}

export interface PromptOrders {
    text: string | null;
    /** Null: nothing to write down. */
    seen: SeenOrders | null;
}

/** The orders' part of one prompt: what is new for this session, and what the prompt itself may order. */
export function promptOrders(
    config: OrdersConfig,
    reader: Reader & { seen: SeenOrders; prompt: string }
): PromptOrders {
    const delivery = config.deliver ? newOrders(reader) : null;
    const hint = config.detect ? hintText(orderHints(reader.prompt)) : null;
    const text = [delivery?.text, hint].filter(Boolean).join("\n\n");
    const changed = delivery !== null && seenChanged(reader.seen, delivery.seen);

    return { text: text || null, seen: changed ? delivery.seen : null };
}
