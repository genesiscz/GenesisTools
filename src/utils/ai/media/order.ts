import { createHash } from "node:crypto";
import { jsonSchema, mediaAskSchema } from "@genesiscz/utils/ai/catalog/media/types";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";

/** free: this Mac, code, own files. quota: a subscription that he pays anyway. money: a metered account. */
export type CostClass = "free" | "quota" | "money";
export const costClassOf = (mode: "subscription" | "metered" | "free"): CostClass =>
    (({ metered: "money", subscription: "quota", free: "free" }) as const)[mode];

export const ORDER_STATES = ["queued", "sending", "running", "ready", "failed", "unsure"] as const;
export type OrderState = (typeof ORDER_STATES)[number];

/** One made part, from the ask to the file: aiDataDir("media", "orders", id + ".json"). Loose, so an older process drops no newer field. */
export const mediaOrderSchema = z.looseObject({
    version: z.literal(1),
    id: z.string(),
    /** The same ask has the same recipe; another version of it has another take. */
    recipe: z.string(),
    take: z.number().int().positive(),
    /** Who asked and what for: "clips/studio/<video>/<scene>/voice". */
    scope: z.string(),
    accountId: z.string(),
    provider: z.string(),
    model: z.string(),
    ask: mediaAskSchema,
    costs: z.enum(["free", "quota", "money"]),
    quote: z.object({ usd: z.number().nullable(), maxUsd: z.number().nullable(), credits: z.number().nullable() }),
    state: z.enum(ORDER_STATES),
    /** Sent with the ask, saved before it. */
    key: z.string(),
    /** The FIRST time that this key went out. A service remembers a key for hours, counted from here; only a new key changes it. */
    keySentAt: z.string().nullable(),
    /** The operation of the AI SDK, saved before the first question for its state. */
    operation: jsonSchema.nullable(),
    /** "busy": the same account is asked again at this time. */
    notBefore: z.string().nullable(),
    yesId: z.string().nullable(),
    /** A person stopped it before the service took it. It never starts by itself again: that needs a new yes. */
    stoppedAt: z.string().nullable().default(null),
    /**
     * Where the service has each picture of the ask, by the content of the picture. Saved before the paid request, so that
     * a new process sends the same words with the same key.
     */
    uploads: z.record(z.string(), z.string()).default({}),
    cost: z.object({ usd: z.number(), source: z.enum(["supplied", "catalog"]) }).nullable(),
    /** What the service counted for it in its own unit, when it says so. */
    usedCredits: z.number().optional(),
    why: z.object({ code: z.string(), text: z.string() }).nullable(),
    file: z
        .object({
            path: z.string(),
            sha: z.string(),
            bytes: z.number(),
            mediaType: z.string(),
            seconds: z.number().nullable(),
        })
        .nullable(),
    words: z
        .array(z.object({ word: z.string(), start: z.number(), end: z.number(), estimated: z.boolean().optional() }))
        .nullable(),
    /** False until the usage log has its row. A new process writes the row that a crash left out. */
    booked: z.boolean(),
    askedAt: z.string(),
    sentAt: z.string().nullable(),
    endedAt: z.string().nullable(),
});
export type MediaOrder = z.infer<typeof mediaOrderSchema>;

const canonical = (value: unknown): unknown =>
    Array.isArray(value)
        ? value.map(canonical)
        : value && typeof value === "object"
          ? Object.fromEntries(
                Object.entries(value)
                    .filter(([, item]) => item !== undefined)
                    .sort(([a], [b]) => (a < b ? -1 : 1))
                    .map(([key, item]) => [key, canonical(item)])
            )
          : value;
export const hashOf = (value: unknown): string =>
    createHash("sha256")
        .update(SafeJSON.stringify(canonical(value)))
        .digest("hex")
        .slice(0, 32);

/** Not in it: the account (the same picture, whoever pays), a path (the content is), and the seconds (see covers). */
export function recipeOf({ provider, model, ask }: Pick<MediaOrder, "provider" | "model" | "ask">): string {
    const { seconds: _seconds, firstFrame, lastFrame, references, ...plain } = ask;
    return hashOf({
        provider,
        model,
        plain,
        first: firstFrame?.sha,
        last: lastFrame?.sha,
        references: references?.map(({ sha }) => sha),
    });
}
/** How much shorter a take may be than its shot: the last picture holds that long. */
const HOLD_SEC = 0.4;

export const covers = ({ file, ask }: MediaOrder, seconds: number | undefined) =>
    seconds === undefined || (file?.seconds ?? ask.seconds ?? 0) + HOLD_SEC >= seconds;

/**
 * What an order takes from the limit. One whose fate is unknown holds all that it could cost, and so does one that the
 * service took and then reported as failed without a word about the charge.
 */
export function heldUsd({
    state,
    quote,
    cost,
    costs,
    operation,
}: Pick<MediaOrder, "state" | "quote" | "cost" | "costs" | "operation">): number {
    if (costs !== "money" || state === "queued" || (state === "failed" && !cost && operation === null)) {
        return 0;
    }

    return cost?.usd ?? quote.maxUsd ?? 0;
}

/**
 * Dollars as a person reads them before a yes. A ceiling is never shown lower than it is stored, so fractions of a cent
 * stay, up to the fourth place, and what is past that goes up.
 */
export function usdText(usd: number): string {
    const places = (Math.ceil(usd * 10_000 - 1e-6) / 10_000).toFixed(4);
    return `$${places.replace(/(\.\d\d\d*?)0+$/, "$1")}`;
}

export type Wish = Pick<MediaOrder, "scope" | "accountId" | "provider" | "model" | "ask" | "costs" | "quote"> & {
    /** Absent: any take that is there. */ take?: number;
};
/** Exactly what a person saw and agreed to: these asks, in this version, on these accounts, at most at these prices. */
export const yesItemSchema = z.object({
    recipe: z.string(),
    take: z.number(),
    accountId: z.string(),
    maxUsd: z.number().nullable(),
    /** For a subscription, whose price is in credits. */
    credits: z.number().nullable(),
    /** The longest that was agreed to. It is not in the recipe, and a price that nobody names grows with it. */
    seconds: z.number().nullable().default(null),
    /** The order that it let go. It is a yes to one bill, so no other order uses it, also when that one is lost. */
    order: z.string().nullable().default(null),
    /** The order was stopped, or its words are gone: then the yes is over. */
    overAt: z.string().nullable().default(null),
});
export type YesItem = z.infer<typeof yesItemSchema>;

export const billItem = (wish: Wish): YesItem => ({
    recipe: recipeOf(wish),
    take: wish.take ?? 1,
    accountId: wish.accountId,
    maxUsd: wish.quote.maxUsd,
    credits: wish.quote.credits,
    seconds: wish.ask.seconds ?? null,
    order: null,
    overAt: null,
});
/** The window shows the bill with it and sends it back with the click, as post.start does. Another plan has another one. */
export const fingerprintOf = (wishes: readonly Wish[]) =>
    hashOf(wishes.map(billItem).sort((a, b) => a.recipe.localeCompare(b.recipe) || a.take - b.take));

/**
 * The order that serves a wish, or the take that a new one gets. A bill and placeOrder ask this one question, so a yes
 * names the take that is really made. The orders come oldest first, as listOrders gives them.
 */
export function servedBy(
    orders: readonly MediaOrder[],
    wish: Wish
): { order: MediaOrder | null; take: number; recipe: string } {
    const recipe = recipeOf(wish);
    const same = orders.filter((order) => order.recipe === recipe);
    const order =
        same.findLast((item) =>
            wish.take === undefined ? item.state !== "ready" || covers(item, wish.ask.seconds) : item.take === wish.take
        ) ?? null;

    return { order, recipe, take: order?.take ?? wish.take ?? Math.max(0, ...same.map((item) => item.take)) + 1 };
}
