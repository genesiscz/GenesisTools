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
});
