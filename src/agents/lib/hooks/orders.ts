import { type OrderHint, orderHints } from "@genesiscz/utils/agents/orders/detect";
import { deliveryText, ordersFor, type StandingOrder } from "@genesiscz/utils/agents/orders/orders";
import { readOrders } from "@genesiscz/utils/agents/orders/store";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { mainCheckoutOf } from "@genesiscz/utils/git/repo-root";
import type { OrdersConfig } from "./sections/orders";

export interface OrderDelivery {
    text: string | null;
    /** The orders the session has seen after this text. */
    told: string[];
}

interface Reader {
    sessionId: string;
    cwd: string;
    now?: Date;
    orders?: readonly StandingOrder[];
}

function inForce({ sessionId, cwd, now = new Date(), orders = readOrders() }: Reader): StandingOrder[] {
    return orders.length > 0 ? ordersFor(orders, { sessionId, project: mainCheckoutOf(cwd), now }) : [];
}

/** Every order in force: for a session whose context is new or was compacted, and for a new subagent. */
export function allOrders(reader: Reader): OrderDelivery {
    const orders = inForce(reader);
    return { text: deliveryText(orders, { fresh: false }), told: orders.map((order) => order.id) };
}

/** The orders a running session has not seen. One that came from its own user message is known there. */
export function newOrders(reader: Reader & { told: readonly string[] }): OrderDelivery {
    const orders = inForce(reader);
    const fresh = orders.filter(
        (order) => !reader.told.includes(order.id) && order.words?.sessionId !== reader.sessionId
    );

    return { text: deliveryText(fresh, { fresh: true }), told: orders.map((order) => order.id) };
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
    told: string[] | null;
}

/** The orders' part of one prompt: what is new for this session, and what the prompt itself may order. */
export function promptOrders(
    config: OrdersConfig,
    reader: Reader & { told: readonly string[]; prompt: string }
): PromptOrders {
    const delivery = config.deliver ? newOrders(reader) : null;
    const hint = config.detect ? hintText(orderHints(reader.prompt)) : null;
    const text = [delivery?.text, hint].filter(Boolean).join("\n\n");
    const changed = delivery !== null && delivery.told.some((id) => !reader.told.includes(id));

    return { text: text || null, told: changed ? delivery.told : null };
}
