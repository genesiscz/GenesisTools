import { randomUUID } from "node:crypto";
import { billItem, fingerprintOf, type MediaOrder, servedBy, type Wish, type YesItem } from "./order";
import {
    changeYeses,
    listOrders,
    readOrder,
    type SpendLimit,
    saveOrder,
    withLedger,
    withOrder,
    writeLimit,
    writeYes,
} from "./store";

/**
 * What only a person decides: the limit, the yes to a bill and the answer to an order whose end nobody knows. A window
 * calls these from a click and a terminal from a typed yes; both refuse an agent before they get here. A stop is the one
 * thing here that anybody may do.
 */

/** "10" means 10 dollars from now on, whatever was spent before. An order whose end is not known still counts. */
export const setLimit = (usd: number): Promise<SpendLimit> => withLedger(async () => writeLimit(usd));

/** The yes to exactly these asks at these prices. `seen` is the fingerprint of the bill that the person had before him. */
export function giveYes(wishes: readonly Wish[], seen: string): Promise<string> {
    if (fingerprintOf(wishes) !== seen) {
        throw new Error("The bill changed since it was shown. Look at the new one first.");
    }

    return agreed(wishes);
}

async function agreed(wishes: readonly Wish[]): Promise<string> {
    const id = `yes_${randomUUID().slice(0, 8)}`;
    const orders = await withLedger(async () => {
        const all = listOrders();
        // A wish may leave its take open. The yes names the one that placeOrder gives it, or it would cover nothing.
        const items = wishes.map((wish) => {
            const { order, take } = servedBy(all, wish);
            return { ...billItem(wish), take, order: order?.id ?? null };
        });
        writeYes({ id, at: new Date().toISOString(), items });
        return all;
    });

    // The new yes ends an older stop of the same part. Dead in between, it stays stopped and he is asked again.
    for (const wish of wishes) {
        const { order } = servedBy(orders, wish);

        if (order?.stoppedAt) {
            await withOrder(order.id, async () => {
                const now = readOrder(order.id);
                return saveOrder({ ...now, stoppedAt: null, why: now.state === "queued" ? null : now.why });
            });
        }
    }

    return id;
}

type Part = Pick<YesItem, "recipe" | "take" | "accountId">;

/** The yes to this part is over, whether an order has used it or not. From here on the door lets nothing of it go. */
export const endYes = ({ recipe, take, accountId }: Part): Promise<boolean> =>
    withLedger(async () => {
        const overAt = new Date().toISOString();
        return changeYeses((item) =>
            item.recipe === recipe && item.take === take && item.accountId === accountId && item.overAt === null
                ? { ...item, overAt }
                : item
        );
    });

/** The job of the order leaves its lock at the end of what it does now. The yes is over already, so nobody has to wait. */
const STOP_WAIT_MS = 2_000;

/**
 * Stops an order for good: no later process takes it up. What the service has taken is paid, so that one goes on, and a stop
 * ends only our wait for it.
 */
export async function stopOrder(
    id: string,
    { text = "You stopped it, and nothing was sent.", waitMs = STOP_WAIT_MS }: { text?: string; waitMs?: number } = {}
): Promise<MediaOrder> {
    const isOpen = ({ state, operation }: MediaOrder) =>
        state === "queued" || (state === "sending" && operation === null);
    const order = readOrder(id);

    if (!isOpen(order)) {
        return order;
    }

    await endYes(order);
    const stopped = await withOrder(
        id,
        async () => {
            const now = readOrder(id);
            const why = now.state === "queued" ? { code: "stopped", text } : now.why;
            return isOpen(now) ? saveOrder({ ...now, stoppedAt: new Date().toISOString(), why }) : now;
        },
        { timeoutMs: waitMs }
    );
    return stopped ?? readOrder(id);
}

/** The service took it and then reported a failure without a word about the charge, so it still holds its money. */
export const chargeUnknown = ({ state, costs, cost, operation }: MediaOrder): boolean =>
    state === "failed" && costs === "money" && cost === null && operation !== null;

/** The answer of a person who looked at the service. After "not-paid" an unsure order goes on as if it was never sent. */
export async function settleOrder(id: string, answer: "paid" | "not-paid"): Promise<MediaOrder> {
    const settled = await withOrder(id, () =>
        withLedger(async () => {
            const order = readOrder(id);

            if (order.state !== "unsure" && !chargeUnknown(order)) {
                throw new Error(`Order ${id} is ${order.state}, so there is nothing to settle`);
            }

            const endedAt = order.endedAt ?? new Date().toISOString();

            if (answer === "paid") {
                const why =
                    order.state === "failed" && order.why
                        ? order.why
                        : { code: "gone", text: "It was paid and the result is lost." };
                const cost = order.costs === "money" ? { usd: order.quote.usd ?? 0, source: "catalog" as const } : null;
                return saveOrder({ ...order, state: "failed", cost, why, endedAt });
            }

            if (order.state === "failed") {
                return saveOrder({ ...order, cost: { usd: 0, source: "supplied" }, booked: true });
            }

            return saveOrder({
                ...order,
                state: "queued",
                key: randomUUID(),
                keySentAt: null,
                operation: null,
                notBefore: null,
                stoppedAt: null,
                why: null,
                sentAt: null,
            });
        })
    );

    if (!settled) {
        throw new Error(`Another process works on order ${id} right now`);
    }

    return settled;
}
