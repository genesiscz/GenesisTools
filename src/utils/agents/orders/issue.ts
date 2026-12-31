import { randomBytes } from "node:crypto";
import { namesOthers } from "./detect";
import { MAX_ORDER_CHARS, type OrderScope, type OrderWords, orderDate, type StandingOrder, scopeWords } from "./orders";
import { changeOrders } from "./store";

/** Who gives the order: a person at a terminal, or an agent with (or without) words of the user as proof. */
export type OrderIssuer =
    | { kind: "person" }
    /** `words`: found in the user's own messages. Null: the agent has none, so it can only propose. */
    | { kind: "agent"; words: OrderWords | null };

export type IssuedOrder = { order: StandingOrder; again: boolean } & (
    | { reach: "active" }
    | { reach: "proposed"; why: string }
);

/**
 * Whether an order may take effect now. An agent's order for its own session needs words of the user. One that reaches
 * other sessions also needs those words to name other agents; else the user is asked first.
 */
export function orderReach(
    scope: OrderScope,
    issuer: OrderIssuer,
    propose: boolean
): { reach: "active" } | { reach: "proposed"; why: string } {
    if (propose) {
        return { reach: "proposed", why: "you asked for a proposal" };
    }

    if (issuer.kind === "person") {
        return { reach: "active" };
    }

    if (!issuer.words) {
        return { reach: "proposed", why: "no words of the user were given (--quote)" };
    }

    if (scope.kind !== "session" && !namesOthers(issuer.words.quote)) {
        return { reach: "proposed", why: `the user's words do not name ${scopeWords(scope)}` };
    }

    return { reach: "active" };
}

function sameScope(a: OrderScope, b: OrderScope): boolean {
    if (a.kind === "session") {
        return b.kind === "session" && a.sessionId === b.sessionId;
    }

    return a.kind === "project" ? b.kind === "project" && a.root === b.root : b.kind === "everywhere";
}

/** Stores an order. The same text in the same scope is the same order: it gets the new end and stays one row. */
export async function issueOrder(input: {
    text: string;
    scope: OrderScope;
    until: Date;
    issuer: OrderIssuer;
    propose: boolean;
    now: Date;
}): Promise<IssuedOrder> {
    const text = input.text.replace(/\s+/g, " ").trim();

    if (!text) {
        throw new Error("The order is empty.");
    }

    if (text.length > MAX_ORDER_CHARS) {
        throw new Error(`The order has ${text.length} characters, and ${MAX_ORDER_CHARS} is the most. Say one thing.`);
    }

    const reach = orderReach(input.scope, input.issuer, input.propose);
    const words = input.issuer.kind === "agent" ? input.issuer.words : null;

    return changeOrders(
        (orders) => {
            const old = orders.find(
                (order) =>
                    order.state !== "ended" &&
                    order.text.toLowerCase() === text.toLowerCase() &&
                    sameScope(order.scope, input.scope)
            );
            const order: StandingOrder = {
                id: old?.id ?? `o_${randomBytes(4).toString("hex")}`,
                text,
                scope: input.scope,
                // A proposal never takes back an order that is in force already.
                state: old?.state === "active" ? "active" : reach.reach,
                createdAt: old?.createdAt ?? input.now.toISOString(),
                until: input.until.toISOString(),
                ...(words ? { words } : old?.words ? { words: old.words } : {}),
            };

            if (old) {
                orders.splice(orders.indexOf(old), 1, order);
            } else {
                orders.push(order);
            }

            return order.state === "active"
                ? { order, again: old !== undefined, reach: "active" }
                : {
                      order,
                      again: old !== undefined,
                      reach: "proposed",
                      why: reach.reach === "proposed" ? reach.why : "",
                  };
        },
        { now: input.now }
    );
}

/** Puts a proposal in force. Null when no proposal has this id. */
export async function confirmOrder(id: string, words: OrderWords | null, now: Date): Promise<StandingOrder | null> {
    return changeOrders(
        (orders) => {
            const order = orders.find((one) => one.id === id && one.state === "proposed");

            if (!order) {
                return null;
            }

            order.state = "active";

            if (words) {
                order.words = words;
            }

            return { ...order };
        },
        { now }
    );
}

/** Ends orders now. Answers the ones that were not ended yet. */
export async function endOrders(ids: readonly string[], now: Date): Promise<StandingOrder[]> {
    return changeOrders(
        (orders) => {
            const ending = orders.filter((order) => ids.includes(order.id) && order.state !== "ended");

            for (const order of ending) {
                order.state = "ended";
                order.until = now.toISOString();
            }

            return ending.map((order) => ({ ...order }));
        },
        { now }
    );
}

/** The line the user reads when an order starts to reach other agents. */
export function noticeLine(order: StandingOrder): string {
    return `⚠️ Notifying other agents: "${order.text}", for ${scopeWords(order.scope)}, until ${orderDate(order.until)}.`;
}
