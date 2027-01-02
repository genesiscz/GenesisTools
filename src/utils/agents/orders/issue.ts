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

/** The same text in the same scope is the same order. */
function sameOrder(order: StandingOrder, other: { text: string; scope: OrderScope }): boolean {
    return order.text.toLowerCase() === other.text.toLowerCase() && sameScope(order.scope, other.scope);
}

function isLive(order: StandingOrder, now: Date): boolean {
    return order.state !== "ended" && Date.parse(order.until) > now.getTime();
}

/** Whether the words were written at or after this time. Words without a time that can be read never are. */
function writtenSince(words: OrderWords, time: string): boolean {
    return Date.parse(words.at ?? "") >= Date.parse(time);
}

/**
 * Whether the words are too old to change what is stored: they were written before an order in force got its terms, or
 * before an order ended or ran out. Else an agent could renew or revive an order with the words that once gave it.
 */
function wordsAreStale(
    rows: readonly StandingOrder[],
    input: { words: OrderWords; until: string; now: Date }
): boolean {
    return rows.some((row) => {
        if (!isLive(row, input.now)) {
            // A proposal that only ran out was never anybody's decision.
            return row.state !== "proposed" && !writtenSince(input.words, row.until);
        }

        return (
            row.state === "active" &&
            row.until !== input.until &&
            !writtenSince(input.words, row.termsAt ?? row.createdAt)
        );
    });
}

/**
 * Whether an order that came from the same message was ended. The agent writes the order and only quotes the message, so
 * with other wording the old words could bring back what was ended. They prove nothing more, also for a second order
 * that the message held: that one becomes a proposal.
 */
function wordsAreSpent(orders: readonly StandingOrder[], words: OrderWords): boolean {
    return orders.some(
        (row) => row.state === "ended" && row.words?.sessionId === words.sessionId && row.words.at === words.at
    );
}

/**
 * Stores an order. The same text in the same scope is the same order: with words or a person behind it, it gets the new
 * end and stays one row. Without them an order in force stays as it is, and the new terms wait beside it as a proposal.
 */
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

    const asked = orderReach(input.scope, input.issuer, input.propose);
    const words = input.issuer.kind === "agent" ? input.issuer.words : null;
    const until = input.until.toISOString();
    const now = input.now.toISOString();

    return changeOrders(
        (orders) => {
            const rows = orders.filter((order) => sameOrder(order, { text, scope: input.scope }));
            const held = rows.find((order) => order.state === "active" && isLive(order, input.now));
            const proposal = rows.find((order) => order.state === "proposed" && isLive(order, input.now));
            const doubt = !words
                ? null
                : wordsAreStale(rows, { words, until, now: input.now })
                  ? "the user's words are older than what they would change"
                  : wordsAreSpent(orders, words)
                    ? "an order from the same message was ended"
                    : null;
            const reach =
                asked.reach === "active" && doubt !== null ? { reach: "proposed" as const, why: doubt } : asked;

            if (reach.reach === "proposed" && held && held.until === until) {
                return { order: { ...held }, again: true, reach: "active" };
            }

            const old = reach.reach === "active" ? (held ?? proposal) : proposal;
            const order: StandingOrder = {
                id: old?.id ?? `o_${randomBytes(4).toString("hex")}`,
                text,
                scope: input.scope,
                state: reach.reach,
                createdAt: old?.createdAt ?? now,
                termsAt: old && old.until === until && old.state === reach.reach ? (old.termsAt ?? old.createdAt) : now,
                until,
                ...(words ? { words } : old?.words ? { words: old.words } : {}),
            };

            if (old) {
                orders.splice(orders.indexOf(old), 1, order);
            } else {
                orders.push(order);
            }

            // Once the order is in force, a proposal of other terms for it is answered.
            if (reach.reach === "active" && proposal && proposal !== old) {
                orders.splice(orders.indexOf(proposal), 1);
            }

            const again = held !== undefined || proposal !== undefined;

            return reach.reach === "active"
                ? { order, again, reach: "active" }
                : { order, again, reach: "proposed", why: reach.why };
        },
        { now: input.now }
    );
}

/**
 * Puts a proposal in force. Null when no proposal has this id. It is checked again under the file's lock: a proposal
 * that ran out, or words that are older than its current terms, are refused. A proposal of new terms for an order in
 * force changes that order, which keeps its id.
 */
export async function confirmOrder(id: string, words: OrderWords | null, now: Date): Promise<StandingOrder | null> {
    return changeOrders(
        (orders) => {
            const proposal = orders.find((one) => one.id === id && one.state === "proposed");

            if (!proposal) {
                return null;
            }

            if (!isLive(proposal, now)) {
                throw new Error(`The proposal ${id} ran out. Propose the order again with a new end.`);
            }

            if (words && !writtenSince(words, proposal.termsAt ?? proposal.createdAt)) {
                throw new Error(`These words were written before the current terms of ${id}. Ask the user again.`);
            }

            const held = orders.find((one) => one.state === "active" && isLive(one, now) && sameOrder(one, proposal));
            const order = held ?? proposal;

            if (held) {
                orders.splice(orders.indexOf(proposal), 1);
                held.until = proposal.until;
            }

            order.state = "active";
            order.termsAt = now.toISOString();

            if (words) {
                order.words = words;
            }

            return { ...order };
        },
        { now }
    );
}

/** Ends orders now, and with one in force the proposals of new terms for it. Answers the ones that were not ended yet. */
export async function endOrders(ids: readonly string[], now: Date): Promise<StandingOrder[]> {
    return changeOrders(
        (orders) => {
            const named = orders.filter((order) => ids.includes(order.id) && order.state !== "ended");
            const inForce = named.filter((order) => order.state === "active");
            const ending = orders.filter(
                (order) =>
                    named.includes(order) ||
                    (order.state === "proposed" && inForce.some((one) => sameOrder(one, order)))
            );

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
