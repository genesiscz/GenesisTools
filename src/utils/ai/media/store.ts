import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FileRef } from "@genesiscz/utils/ai/catalog/media/types";
import { aiDataDir } from "@genesiscz/utils/ai/config/paths";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync, atomicWriteIo } from "@genesiscz/utils/storage/atomic-file";
import { LockTimeoutError, withFileLock } from "@genesiscz/utils/storage/file-lock";
import { readJsonFile } from "@genesiscz/utils/storage/json-file";
import { z } from "zod";
import { covers, type MediaOrder, mediaOrderSchema, servedBy, type Wish, type YesItem, yesItemSchema } from "./order";

/** The orders on the disk: one file for each, so a crash loses at most the one that was being written. */

const mediaDir = (...parts: string[]) => aiDataDir("media", ...parts);
/** One file for each order. A program that shows orders watches this folder. */
export const ordersDir = (): string => mediaDir("orders");
const orderPath = (id: string) => join(ordersDir(), `${id}.json`);
const limitPath = () => mediaDir("limit.json");
const yesPath = () => mediaDir("yes.json");

/** One writer at a time for the limit, the yes and every start, in all processes. */
export const withLedger = <T>(work: () => Promise<T>): Promise<T> =>
    withFileLock(mediaDir("ledger.lock"), work, { timeoutMs: 30_000 });

/**
 * The owner of an order. It belongs to a process and not to a time, because a laptop sleeps: a sleeping owner is still
 * the owner, and a dead one is known at once. Null: another process has it.
 */
export async function withOrder<T>(
    id: string,
    work: () => Promise<T>,
    { timeoutMs = 200 }: { timeoutMs?: number } = {}
): Promise<T | null> {
    let owned = false;

    try {
        return await withFileLock(
            `${orderPath(id)}.lock`,
            () => {
                owned = true;
                return work();
            },
            { timeoutMs }
        );
    } catch (error) {
        if (!owned && error instanceof LockTimeoutError) {
            return null;
        }

        throw error;
    }
}

/** On the disk when it returns, the name included: a power cut right after a start must not bring back "queued". */
function writeDurable<S extends z.ZodType>(path: string, schema: S, value: z.input<S>): z.infer<S> {
    const checked = schema.parse(value);
    atomicWriteFileSync(path, `${SafeJSON.stringify(checked, null, 2)}\n`);

    // Windows refuses to sync a folder (EPERM). The content of the file is synced already.
    if (process.platform !== "win32") {
        const folder = openSync(dirname(path), "r");

        try {
            atomicWriteIo.fsyncSync(folder);
        } finally {
            closeSync(folder);
        }
    }

    return checked;
}

export function readOrder(id: string): MediaOrder {
    const order = readJsonFile(orderPath(id), mediaOrderSchema);

    if (!order) {
        throw new Error(`There is no media order ${id}`);
    }

    return order;
}

export const saveOrder = (order: MediaOrder): MediaOrder => writeDurable(orderPath(order.id), mediaOrderSchema, order);

/** Oldest first. A file that cannot be read throws, because an order that nobody can count could be a paid one. */
export function listOrders(scope = ""): MediaOrder[] {
    const dir = ordersDir();

    return (existsSync(dir) ? readdirSync(dir) : [])
        .filter((name) => name.endsWith(".json"))
        .map((name) => readOrder(name.slice(0, -".json".length)))
        .filter((order) => order.scope.startsWith(scope))
        .sort((a, b) => a.askedAt.localeCompare(b.askedAt));
}

const limitSchema = z.object({ version: z.literal(1), usd: z.number().nonnegative(), since: z.string() });
export type SpendLimit = z.infer<typeof limitSchema>;

/** Dollars from "since" on. No file is 0. It never fills up again by itself, because only a person raises it. */
export const readLimit = (): SpendLimit => readJsonFile(limitPath(), limitSchema) ?? { version: 1, usd: 0, since: "" };

export const writeLimit = (usd: number): SpendLimit =>
    writeDurable(limitPath(), limitSchema, { version: 1, usd, since: new Date().toISOString() });

const yesSchema = z.object({ id: z.string(), at: z.string(), items: z.array(yesItemSchema) });
const yesFileSchema = z.object({ version: z.literal(1), given: z.array(yesSchema) });
export type Yes = z.infer<typeof yesSchema>;

export const readYeses = (): Yes[] => readJsonFile(yesPath(), yesFileSchema)?.given ?? [];

/** Only under withLedger. Answers whether an item changed. */
export function changeYeses(change: (item: YesItem, yes: Yes) => YesItem): boolean {
    const before = readYeses();
    const given = before.map((yes) => ({ ...yes, items: yes.items.map((item) => change(item, yes)) }));
    const isNew = given.some(({ items }, at) => items.some((item, index) => item !== before[at]?.items[index]));

    if (isNew) {
        writeDurable(yesPath(), yesFileSchema, { version: 1, given });
    }

    return isNew;
}

/** A yes that was given before its order was written belongs to that order from now on. Only under withLedger. */
function bindYes({ id, recipe, take, accountId }: MediaOrder): void {
    changeYeses((item) =>
        item.recipe === recipe && item.take === take && item.accountId === accountId && item.order === null
            ? { ...item, order: id }
            : item
    );
}

export function writeYes(yes: Yes): void {
    writeDurable(yesPath(), yesFileSchema, { version: 1, given: [...readYeses(), yes] });
}

/**
 * An order that no service took yet takes the newest wish: another price, another account or a shorter shot. The yes
 * names all of them, so an old one does not fit any more and the bill is shown again. Somebody who asks again for what is
 * free takes his stop back; what costs needs a new yes for that.
 */
async function refreshed(order: MediaOrder, wish: Wish): Promise<MediaOrder> {
    const isFree = order.costs === "free" && wish.costs === "free";

    if (order.state !== "queued" && !(isFree && order.stoppedAt)) {
        return order;
    }

    const { take: _take, ...newest } = wish;
    const renewed = await withOrder(
        order.id,
        async () => {
            const now = readOrder(order.id);
            const again = isFree && now.stoppedAt ? { ...now, stoppedAt: null, why: null } : now;
            const next = now.state === "queued" ? { ...again, ...newest } : again;
            return next === now ? now : saveOrder(next);
        },
        { timeoutMs: 0 }
    );

    // Null: somebody drives it right now and has read it already, so it stays as it is.
    return renewed ?? order;
}

/**
 * The seconds are not in the recipe, so an order on its way can be shorter than a wish that names no take. It would hand
 * out a shorter clip than the bill named, and a second take beside it would be paid without anybody asking for it.
 */
function refuseShort(order: MediaOrder, wish: Wish, orders: readonly MediaOrder[]): void {
    const { id, state, ask, recipe } = order;

    if (wish.take !== undefined || state === "ready" || state === "failed" || covers(order, wish.ask.seconds)) {
        return;
    }

    const next = Math.max(...orders.filter((item) => item.recipe === recipe).map((item) => item.take)) + 1;
    const then =
        state === "unsure"
            ? "Say how it ended first."
            : `Wait for it, or order another one, which is paid again, as take ${next}.`;
    throw new Error(
        `Order ${id} of this ask is ${state} with ${ask.seconds ?? "an unknown number of"} s, and this needs ${wish.ask.seconds} s. ${then}`
    );
}

/** Finds the order of a wish or writes a new one, under one lock, so two windows get the same. Nothing is paid here. */
export function placeOrder(wish: Wish): Promise<{ order: MediaOrder; isNew: boolean }> {
    return withLedger(async () => {
        const orders = listOrders();
        const { order: known, take, recipe } = servedBy(orders, wish);

        if (known) {
            const order = await refreshed(known, wish);
            // Takes do not change under this lock, so the list of before the refresh names the same next one.
            refuseShort(order, wish, orders);
            return { order, isNew: false };
        }

        const order = saveOrder({
            ...wish,
            version: 1,
            id: `mo_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
            recipe,
            take,
            state: "queued",
            key: randomUUID(),
            keySentAt: null,
            operation: null,
            notBefore: null,
            yesId: null,
            stoppedAt: null,
            uploads: {},
            cost: null,
            why: null,
            file: null,
            words: null,
            booked: false,
            askedAt: new Date().toISOString(),
            sentAt: null,
            endedAt: null,
        });
        bindYes(order);
        logger.debug({ id: order.id, scope: order.scope, take, costs: order.costs }, "media: a new order");
        return { order, isNew: true };
    });
}

const shaOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Names a file by its content, for a picture that goes into an ask. */
export const fileRefOf = (path: string): FileRef => ({ path, sha: shaOf(readFileSync(path)) });

/** The bytes that the person agreed to. A file that changed since then is another ask. */
export function readRef({ path, sha }: FileRef): Uint8Array {
    const bytes = readFileSync(path);

    if (shaOf(bytes) !== sha) {
        throw new Error(`${path} is not the file any more that was asked for`);
    }

    return bytes;
}

const ENDINGS: Record<string, string> = {
    "video/mp4": "mp4",
    "video/webm": "webm",
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/x-aiff": "aiff",
    "audio/aiff": "aiff",
};

/** A result under the name of its content: it is always whole, and nothing cleans up what was paid. */
export function keepFile(bytes: Uint8Array, mediaType: string): { path: string; sha: string } {
    const sha = shaOf(bytes);
    const ending = ENDINGS[mediaType.split(";")[0]?.trim().toLowerCase() ?? ""] ?? "bin";
    const path = join(mediaDir("files"), `${sha.slice(0, 32)}.${ending}`);

    if (!existsSync(path)) {
        atomicWriteFileSync(path, bytes);
    }

    return { path, sha };
}
