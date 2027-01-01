import type { MediaQuote } from "@genesiscz/utils/ai/catalog/media/types";
import type { MediaFeatures } from "@genesiscz/utils/ai/providers/plugin-types";
import { heldUsd, type MediaOrder, type OrderState, usdText, type YesItem } from "./order";
import {
    changeYeses,
    listOrders,
    readLimit,
    readOrder,
    readYeses,
    type SpendLimit,
    saveOrder,
    withLedger,
    type Yes,
} from "./store";

/**
 * 🛑 The door to money. A paid request leaves this Mac at one place only: `maker.start(permit)` in `drive.ts`. It takes
 * a Permit, and only `reserve()` below makes one, after `admit()` said yes.
 *
 * `ai.image` does not come through here. So a key account whose pictures are ordered here (OpenAI, xAI) declares no
 * `image` capability, and `ai.image` cannot reach it.
 */

export type Repeat = MediaFeatures["repeat"];
export type Refusal = { ok: false; code: "price" | "limit" | "yes"; text: string };

/** Their end is not known, so they hold their money however old they are. */
const OPEN: ReadonlySet<OrderState> = new Set(["sending", "running", "unsure"]);

/** What the other orders take from the limit now. */
export function heldBeside(orders: readonly MediaOrder[], limit: SpendLimit, id?: string): number {
    return orders
        .filter((order) => order.id !== id && (OPEN.has(order.state) || (order.sentAt ?? "") >= limit.since))
        .reduce((sum, order) => sum + heldUsd(order), 0);
}

/** The limit, what the orders took from it since a person set it, and what is left. */
export function limitNow(orders: readonly MediaOrder[] = listOrders()) {
    const limit = readLimit();
    const held = heldBeside(orders, limit);
    return { usd: limit.usd, since: limit.since || null, heldUsd: held, leftUsd: Math.max(0, limit.usd - held) };
}

/** Exactly this recipe, this take and this account, at this price or more, not longer, and for this one order. */
function covered(item: YesItem, { id, recipe, take, accountId, costs, quote, ask }: MediaOrder): boolean {
    if (item.recipe !== recipe || item.take !== take || item.accountId !== accountId) {
        return false;
    }

    if (item.overAt !== null || (item.order !== null && item.order !== id)) {
        return false;
    }

    if ((ask.seconds ?? 0) > (item.seconds ?? 0)) {
        return false;
    }

    if (costs === "money") {
        return (item.maxUsd ?? 0) + 1e-9 >= (quote.maxUsd ?? Number.POSITIVE_INFINITY);
    }

    return quote.credits === null ? item.credits === null : (item.credits ?? 0) >= quote.credits;
}

/** THE check, as a pure function: may this order leave now? */
export function admit(input: {
    order: MediaOrder;
    orders: readonly MediaOrder[];
    limit: SpendLimit;
    yeses: readonly Yes[];
}): { ok: true; yesId: string | null } | Refusal {
    const { order, orders, limit, yeses } = input;
    const { costs, quote } = order;

    // A stop can stand beside a yes that covers it: a process died between the two, or the order was busy. Refused
    // here, the person is asked again, and that yes takes the stop back.
    if (order.stoppedAt !== null) {
        return { ok: false, code: "yes", text: "This order was stopped, so it needs a new yes." };
    }

    if (costs === "free") {
        return { ok: true, yesId: null };
    }

    if (costs === "money") {
        const { maxUsd } = quote;

        // A price of 0 on an account that costs money is a mistake in a row and no present.
        if (maxUsd === null || !(maxUsd > 0)) {
            return { ok: false, code: "price", text: "No price is known for this, so the limit cannot hold." };
        }

        if (!(limit.usd > 0)) {
            return { ok: false, code: "limit", text: "The spending limit is 0. Only a person can raise it." };
        }

        const held = heldBeside(orders, limit, order.id);

        if (!(held + maxUsd <= limit.usd + 1e-9)) {
            const left = Math.max(0, limit.usd - held);
            const text = `The limit of ${usdText(limit.usd)} has ${usdText(left)} left, and this needs ${usdText(maxUsd)}.`;
            return { ok: false, code: "limit", text };
        }
    }

    const yes = yeses.find(({ items }) => items.some((item) => covered(item, order)));

    if (!yes) {
        const text =
            costs === "quota"
                ? "This uses up a subscription, and no person has said yes to it yet."
                : `No person has said yes to exactly this part at ${usdText(quote.maxUsd ?? 0)} yet.`;
        return { ok: false, code: "yes", text };
    }

    return { ok: true, yesId: yes.id };
}

/** The same check with what the disk says now. */
export const admitNow = (order: MediaOrder) =>
    admit({ order, orders: listOrders(), limit: readLimit(), yeses: readYeses() });

export type Step = "start" | "start-again" | "wait" | "search" | "unsure" | "check" | "rest";
/** The service counts from the moment that it got the key, and its clock is not ours. */
const KEY_MARGIN_MS = 5 * 60_000;

/**
 * What comes next for an order. "sending" means that no answer came: its process died, or the service said nothing clear.
 * Then the provider says what is safe: the same key again, its own list, or a person.
 */
export function nextStep(
    order: Pick<MediaOrder, "state" | "costs" | "operation" | "notBefore" | "keySentAt" | "stoppedAt">,
    repeat: Repeat,
    now: Date
): Step {
    const early = order.notBefore !== null && Date.parse(order.notBefore) > now.getTime();
    const isStopped = order.stoppedAt !== null;

    switch (order.state) {
        case "queued":
            return isStopped ? "rest" : early ? "wait" : "start";
        case "running":
            return "check";
        case "sending": {
            if (order.operation !== null) {
                return "check";
            }

            if (order.costs === "free") {
                return isStopped ? "rest" : "start-again";
            }

            if (repeat.how === "search") {
                return early ? "wait" : "search";
            }

            // After a stop nothing is sent any more, also not with the same key. Then only a person can find out.
            if (repeat.how === "ask" || order.keySentAt === null || isStopped) {
                return "unsure";
            }

            const age = now.getTime() - Date.parse(order.keySentAt);

            // A clock that went back tells nothing about the age of the key.
            if (!(age >= 0 && age <= repeat.hours * 3_600_000 - KEY_MARGIN_MS)) {
                return "unsure";
            }

            return early ? "wait" : "start-again";
        }
        case "ready":
        case "failed":
        case "unsure":
            return "rest";
    }
}

/** A refused start that was never sent stays queued. One that may have been sent before is unsure, and never "not paid". */
export const refusedStart = (state: OrderState): OrderState => (state === "sending" ? "unsure" : state);

const dearer = (first: number | null, second: number | null): number | null =>
    first === null || second === null ? (first ?? second) : Math.max(first, second);

/**
 * The price that an order is admitted and held at: the one of today. An order in "sending" may have a bill at the price
 * of its first request already, so a price that fell since then does not make it cheaper.
 */
export function quoteOf({ state, quote }: Pick<MediaOrder, "state" | "quote">, today?: MediaQuote): MediaQuote {
    if (!today || state !== "sending") {
        return today ?? quote;
    }

    return {
        usd: dearer(quote.usd, today.usd),
        maxUsd: dearer(quote.maxUsd, today.maxUsd),
        credits: dearer(quote.credits, today.credits),
    };
}

/** Nobody can make one outside this file: the class is not exported. */
class StartPermit {
    readonly #made = true;

    constructor(readonly order: MediaOrder) {}

    static is(value: unknown): value is StartPermit {
        return typeof value === "object" && value !== null && #made in value;
    }
}

/** Proof that the money of this order is held. Its state is "sending" on the disk already. */
export type Permit = StartPermit;
export const isPermit = (value: Permit | MediaOrder): value is Permit => StartPermit.is(value);

/**
 * 🛑 THE ONE DOOR TO MONEY, asked at EVERY start: the first one, one after "too many requests", one after a crash and one
 * with the same key. It reads the limit and the yes of this moment, so a limit that a person took back to 0 stops what
 * was ordered before. It writes "sending" to the disk before anything leaves the Mac. Without a permit it answers the
 * order with the reason in `why`.
 */
export function reserve(
    id: string,
    now: {
        repeat: Repeat;
        /** The price of today. Absent: the service named it, and the order has it. */
        quote?: MediaQuote;
    }
): Promise<Permit | MediaOrder> {
    return withLedger(async () => {
        const saved = readOrder(id);
        const step = nextStep(saved, now.repeat, new Date());

        if (step !== "start" && step !== "start-again") {
            return saved;
        }

        const order = { ...saved, quote: quoteOf(saved, now.quote) };
        const answer = admitNow(order);

        if (!answer.ok) {
            const { code, text } = answer;
            return saveOrder({ ...order, state: refusedStart(order.state), why: { code, text } });
        }

        const { yesId } = answer;

        // Used up before anything leaves, so a lost file of this order gives the yes to no other one.
        changeYeses((item, yes) => (yes.id === yesId && covered(item, order) ? { ...item, order: order.id } : item));
        const stamp = new Date().toISOString();
        const { since } = readLimit();
        // A clock that was set back must not date the order before the limit, where it would not count.
        const sentAt = stamp > since ? stamp : since;
        return new StartPermit(
            saveOrder({
                ...order,
                state: "sending",
                yesId,
                why: null,
                notBefore: null,
                sentAt,
                keySentAt: order.keySentAt ?? stamp,
            })
        );
    });
}
