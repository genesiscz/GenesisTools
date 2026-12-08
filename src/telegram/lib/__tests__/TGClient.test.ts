import { describe, expect, it } from "bun:test";
import bigInt from "big-integer";
import { Api } from "telegram";
import { TGClient } from "../TGClient";

const USER_ID = bigInt(4242);
const INPUT_PEER = new Api.InputPeerUser({ userId: USER_ID, accessHash: bigInt(0) });

function invented(id: number): Api.Message {
    return new Api.Message({
        id,
        peerId: new Api.PeerUser({ userId: USER_ID }),
        date: 1_750_000_000 + id * 60,
        message: `invented message ${id}`,
    });
}

function page(messages: Api.TypeMessage[]): Api.messages.Messages {
    return new Api.messages.Messages({ messages, chats: [], users: [] });
}

async function collectIds(iterator: AsyncGenerator<Api.Message>): Promise<number[]> {
    const ids: number[] = [];

    for await (const message of iterator) {
        ids.push(message.id);
    }

    return ids;
}

describe("TGClient.getMessages with a takeout", () => {
    it("pages GetHistory through InvokeWithTakeout until an empty page, in order, without service messages", async () => {
        const client = new TGClient(1, "0".repeat(32));
        const requests: Api.InvokeWithTakeout[] = [];
        const service = new Api.MessageService({
            id: 5,
            peerId: new Api.PeerUser({ userId: USER_ID }),
            date: 1_750_000_300,
            action: new Api.MessageActionEmpty(),
        });
        const pages = [
            page([invented(9), invented(8), invented(7)]),
            page([invented(6), service, invented(4)]),
            page([]),
            page([invented(1)]),
        ];
        Object.assign(client.raw, {
            getInputEntity: async () => INPUT_PEER,
            invoke: async (request: Api.InvokeWithTakeout) => {
                if (request.query instanceof Api.messages.GetSplitRanges) {
                    return [];
                }

                requests.push(request);
                return pages.shift();
            },
        });

        const ids = await collectIds(
            client.getMessages("4242", { takeout: { id: bigInt(77) }, offsetDate: 1_800_000_000 })
        );

        expect(ids).toEqual([9, 8, 7, 6, 4]);
        expect(requests.map((request) => request.takeoutId.toString())).toEqual(["77", "77", "77"]);
        expect(
            requests.map((request) =>
                request.query instanceof Api.messages.GetHistory
                    ? [request.query.offsetId, request.query.offsetDate]
                    : null
            )
        ).toEqual([
            [0, 1_800_000_000],
            [7, 0],
            [4, 0],
        ]);
    });
});

describe("TGClient.getMessages with a takeout and split ranges", () => {
    it("reads each range newest first through InvokeWithMessagesRange, each until its empty page", async () => {
        const client = new TGClient(1, "0".repeat(32));
        const older = new Api.MessageRange({ minId: 1, maxId: 5 });
        const newer = new Api.MessageRange({ minId: 6, maxId: 10 });
        const pagesByRange = new Map<number, Api.messages.Messages[]>([
            [10, [page([invented(9), invented(8)]), page([])]],
            [5, [page([invented(3), invented(2)]), page([])]],
        ]);
        const asked: Array<[number, number]> = [];
        Object.assign(client.raw, {
            getInputEntity: async () => INPUT_PEER,
            invoke: async (request: Api.InvokeWithTakeout) => {
                if (request.query instanceof Api.messages.GetSplitRanges) {
                    return [older, newer];
                }

                if (!(request.query instanceof Api.InvokeWithMessagesRange)) {
                    throw new Error("a takeout page without its message range");
                }

                const getHistory = request.query.query;
                asked.push([
                    request.query.range.maxId,
                    getHistory instanceof Api.messages.GetHistory ? getHistory.offsetId : -1,
                ]);
                return pagesByRange.get(request.query.range.maxId)?.shift();
            },
        });

        const ids = await collectIds(client.getMessages("4242", { takeout: { id: bigInt(77) } }));

        expect(ids).toEqual([9, 8, 3, 2]);
        expect(asked).toEqual([
            [10, 0],
            [10, 8],
            [5, 0],
            [5, 2],
        ]);
    });

    it("skips a range that holds no message below maxId", async () => {
        const client = new TGClient(1, "0".repeat(32));
        const ranges = [new Api.MessageRange({ minId: 1, maxId: 5 }), new Api.MessageRange({ minId: 6, maxId: 10 })];
        const asked: number[] = [];
        Object.assign(client.raw, {
            getInputEntity: async () => INPUT_PEER,
            invoke: async (request: Api.InvokeWithTakeout) => {
                if (request.query instanceof Api.messages.GetSplitRanges) {
                    return ranges;
                }

                if (request.query instanceof Api.InvokeWithMessagesRange) {
                    asked.push(request.query.range.maxId);
                }

                return page([]);
            },
        });

        await collectIds(client.getMessages("4242", { takeout: { id: bigInt(77) }, maxId: 6 }));

        expect(asked).toEqual([5]);
    });
});

describe("TGClient.disconnect", () => {
    it("clears the GramJS release timers and closes the media connections before it destroys the client", async () => {
        const client = new TGClient(1, "0".repeat(32));
        const timers = new Map([[2, setTimeout(() => undefined, 60_000)]]);
        const cleaned: number[] = [];
        let destroyed = false;
        Object.assign(client.raw, {
            _exportedSenderReleaseTimeouts: timers,
            _exportedSenderPromises: new Map([[2, Promise.resolve(undefined)]]),
            _cleanupExportedSender: async (dcId: number) => {
                cleaned.push(dcId);
            },
            destroy: async () => {
                destroyed = true;
            },
        });

        await client.disconnect();

        expect([timers.size, cleaned, destroyed]).toEqual([0, [2], true]);
    });

    it("destroys the client even when a media connection fails to close, then throws that error", async () => {
        const client = new TGClient(1, "0".repeat(32));
        let destroyed = false;
        Object.assign(client.raw, {
            _exportedSenderReleaseTimeouts: new Map(),
            _exportedSenderPromises: new Map([[4, Promise.resolve(undefined)]]),
            _cleanupExportedSender: async () => {
                throw new Error("invented cleanup failure");
            },
            destroy: async () => {
                destroyed = true;
            },
        });

        await expect(client.disconnect()).rejects.toThrow("invented cleanup failure");
        expect(destroyed).toBe(true);
    });
});

describe("TGClient.getMessages without a takeout", () => {
    it("iterates in calls of at most 3000 messages, going on below the last id", async () => {
        const client = new TGClient(1, "0".repeat(32));
        const all = Array.from({ length: 7000 }, (_, index) => invented(7000 - index));
        const calls: Array<{ limit?: number; offsetId?: number; offsetDate?: number }> = [];
        const offsetIdKeys: boolean[] = [];
        Object.assign(client.raw, {
            iterMessages: (_peer: unknown, params: { limit?: number; offsetId?: number; offsetDate?: number }) => {
                calls.push({ limit: params.limit, offsetId: params.offsetId, offsetDate: params.offsetDate });
                offsetIdKeys.push("offsetId" in params);
                const below = params.offsetId ?? Number.POSITIVE_INFINITY;
                const start = all.findIndex((message) => message.id < below);
                const chunk = all.slice(start, start + (params.limit ?? all.length));

                return (async function* () {
                    yield* chunk;
                })();
            },
        });

        const ids = await collectIds(client.getMessages("4242", { offsetDate: 1_900_000_000 }));

        expect(ids.length).toBe(7000);
        expect([ids[0], ids.at(-1)]).toEqual([7000, 1]);
        expect(calls).toEqual([
            { limit: 3000, offsetId: undefined, offsetDate: 1_900_000_000 },
            { limit: 3000, offsetId: 4001, offsetDate: undefined },
            { limit: 3000, offsetId: 1001, offsetDate: undefined },
        ]);
        expect(offsetIdKeys).toEqual([false, true, true]);
    });

    it("passes maxId only on the first call, and no key with an undefined value", async () => {
        const client = new TGClient(1, "0".repeat(32));
        const all = Array.from({ length: 4000 }, (_, index) => invented(4000 - index));
        const keys: string[][] = [];
        Object.assign(client.raw, {
            iterMessages: (_peer: unknown, params: { limit?: number; offsetId?: number; maxId?: number }) => {
                keys.push(Object.keys(params).sort());
                const below = params.offsetId ?? params.maxId ?? Number.POSITIVE_INFINITY;
                const start = all.findIndex((message) => message.id < below);
                const chunk = all.slice(start, start + (params.limit ?? all.length));

                return (async function* () {
                    yield* chunk;
                })();
            },
        });

        const withMaxId = await collectIds(client.getMessages("4242", { maxId: 3901, limit: 3500 }));
        const plainKeys = keys.splice(0);
        await collectIds(client.getMessages("4242", { limit: 10 }));

        expect([withMaxId.length, withMaxId[0], withMaxId.at(-1)]).toEqual([3500, 3900, 401]);
        expect(plainKeys).toEqual([
            ["limit", "maxId"],
            ["limit", "offsetId"],
        ]);
        expect(keys).toEqual([["limit"]]);
    });
});
