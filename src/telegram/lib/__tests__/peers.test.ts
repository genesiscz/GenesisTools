import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bigInt from "big-integer";
import { Api, utils } from "telegram";
import type { EntityLike } from "telegram/define";
import type { ChatTarget } from "../dialogs";
import {
    backfillSenders,
    bareIdOfChatKey,
    inputPeerFromRow,
    peerInputFromEntity,
    peerKeyOf,
    senderNamesForExport,
} from "../peers";
import { type PeerRow, TelegramHistoryStore } from "../TelegramHistoryStore";
import type { SerializedMessage } from "../TelegramMessage";
import { TGClient } from "../TGClient";

const GROUP_ID = "8001";

function inventedUser(id: number, fields: Partial<Api.User> = {}): Api.User {
    return new Api.User({ id: bigInt(id), firstName: `Invented${id}`, accessHash: bigInt(77), ...fields });
}

function channel(id: number, megagroup: boolean, min = false): Api.Channel {
    return new Api.Channel({
        id: bigInt(id),
        title: `Invented channel ${id}`,
        photo: new Api.ChatPhotoEmpty(),
        date: 1_700_000_000,
        megagroup,
        min,
        accessHash: bigInt(55),
    });
}

function row(fields: Partial<PeerRow>): PeerRow {
    return {
        peer_key: "5001",
        peer_id: "5001",
        peer_type: "user",
        kind: "user",
        display_name: "Invented",
        username: null,
        access_hash: null,
        updated_at_unix: 0,
        ...fields,
    };
}

function message(id: number, senderId: string | undefined): SerializedMessage {
    const dateUnix = 1_750_000_000 + id * 60;
    return {
        id,
        senderId,
        text: `invented text ${id}`,
        mediaDescription: undefined,
        isOutgoing: false,
        date: new Date(dateUnix * 1000).toISOString(),
        dateUnix,
    };
}

/** Answers getMessagesByIds with one message per id whose sender it knows, each with its sender entity attached. */
class SenderClient extends TGClient {
    readonly calls: number[][] = [];

    constructor(private readonly senders: Map<number, Api.User>) {
        super(1, "0".repeat(32));
    }

    override async getMessagesByIds(_peer: EntityLike, ids: number[]): Promise<Api.Message[]> {
        this.calls.push(ids);
        return ids.flatMap((id) => {
            const sender = this.senders.get(id);

            if (!sender) {
                return [];
            }

            const found = new Api.Message({
                id,
                peerId: new Api.PeerChat({ chatId: bigInt(GROUP_ID) }),
                date: 1,
                message: "",
            });
            found._sender = sender;
            return [found];
        });
    }
}

describe("peerKeyOf", () => {
    it("gives the marked id of GramJS for each type, short channel ids included", () => {
        const shortChannel = new Api.PeerChannel({ channelId: bigInt(123456789) });

        expect(peerKeyOf("user", "5001")).toBe("5001");
        expect(peerKeyOf("chat", "4242")).toBe("-4242");
        expect(peerKeyOf("channel", "7000000001")).toBe("-1007000000001");
        expect(peerKeyOf("channel", "123456789")).toBe(utils.getPeerId(shortChannel));
        expect(peerKeyOf("channel", "123456789")).toBe("-100123456789");
    });
});

describe("peerInputFromEntity", () => {
    it("reads a user, a basic group and both kinds of channel", () => {
        expect(peerInputFromEntity(inventedUser(5001, { lastName: "Person", username: "invented_one" }))).toEqual({
            peer_key: "5001",
            peer_id: "5001",
            peer_type: "user",
            kind: "user",
            display_name: "Invented5001 Person",
            username: "invented_one",
            access_hash: "77",
        });
        expect(
            peerInputFromEntity(
                new Api.Chat({
                    id: bigInt(4242),
                    title: "Invented group",
                    photo: new Api.ChatPhotoEmpty(),
                    participantsCount: 3,
                    date: 1_700_000_000,
                    version: 1,
                })
            )
        ).toEqual({
            peer_key: "-4242",
            peer_id: "4242",
            peer_type: "chat",
            kind: "group",
            display_name: "Invented group",
            username: null,
            access_hash: null,
        });
        expect(peerInputFromEntity(channel(7001, true))).toMatchObject({
            peer_key: "-1007001",
            peer_type: "channel",
            kind: "group",
            access_hash: "55",
        });
        expect(peerInputFromEntity(channel(7002, false))).toMatchObject({ kind: "channel", access_hash: "55" });
    });

    it("keeps no hash of a min entity and returns null for anything else", () => {
        expect(peerInputFromEntity(inventedUser(5002, { min: true }))?.access_hash).toBeNull();
        expect(peerInputFromEntity(channel(7003, false, true))?.access_hash).toBeNull();
        expect(peerInputFromEntity(new Api.PeerUser({ userId: bigInt(5001) }))).toBeNull();
        expect(peerInputFromEntity(undefined)).toBeNull();
    });
});

describe("inputPeerFromRow", () => {
    it("builds the input peer of each MTProto type, and null when a needed hash is missing", () => {
        expect(inputPeerFromRow(row({ access_hash: "77" }))).toBeInstanceOf(Api.InputPeerUser);
        expect(inputPeerFromRow(row({}))).toBeNull();
        expect(inputPeerFromRow(row({ peer_type: "chat", kind: "group" }))).toBeInstanceOf(Api.InputPeerChat);
        expect(inputPeerFromRow(row({ peer_type: "channel", kind: "group", access_hash: "55" }))).toBeInstanceOf(
            Api.InputPeerChannel
        );
        expect(inputPeerFromRow(row({ peer_type: "channel", kind: "group" }))).toBeNull();
        expect(inputPeerFromRow(row({ peer_type: "channel", kind: "channel" }))).toBeNull();

        const channelPeer = inputPeerFromRow(
            row({ peer_id: "7001", peer_type: "channel", kind: "channel", access_hash: "55" })
        );
        expect(channelPeer).toBeInstanceOf(Api.InputPeerChannel);
        expect(channelPeer instanceof Api.InputPeerChannel && channelPeer.channelId.toString()).toBe("7001");
    });
});

describe("backfillSenders and senderNamesForExport", () => {
    let store: TelegramHistoryStore;
    let dbPath: string;

    beforeEach(() => {
        dbPath = join(tmpdir(), `telegram-backfill-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
        store = new TelegramHistoryStore();
        store.open(dbPath);
    });

    afterEach(() => {
        store.close();

        if (existsSync(dbPath)) {
            unlinkSync(dbPath);
        }
    });

    it("asks for one message per unknown sender in calls of 100 and stores the senders Telegram returns", async () => {
        const messages = Array.from({ length: 150 }, (_, index) => message(index + 1, String(10_000 + index)));
        store.insertMessages(GROUP_ID, messages);
        const senders = new Map<number, Api.User>();

        for (let id = 1; id < 150; id++) {
            senders.set(id, inventedUser(10_000 + id - 1));
        }

        const client = new SenderClient(senders);
        const target: ChatTarget = {
            chatId: GROUP_ID,
            peerId: GROUP_ID,
            kind: "group",
            chatType: "group",
            title: "Invented group",
            username: null,
            peer: GROUP_ID,
        };

        const learned = await backfillSenders(client, store, target);

        expect(learned).toBe(149);
        expect(client.calls.map((ids) => ids.length)).toEqual([100, 50]);
        expect(store.getUnknownSenders(GROUP_ID)).toEqual([{ senderId: "10149", messageId: 150 }]);
    });

    it("asks an older message of a sender when Telegram no longer returns the newest one", async () => {
        store.insertMessages(GROUP_ID, [message(300, "20001"), message(301, "20001"), message(302, "20002")]);
        const client = new SenderClient(new Map([[300, inventedUser(20001)]]));
        const target: ChatTarget = {
            chatId: GROUP_ID,
            peerId: GROUP_ID,
            kind: "group",
            chatType: "group",
            title: "Invented group",
            username: null,
            peer: GROUP_ID,
        };

        const learned = await backfillSenders(client, store, target);

        expect(learned).toBe(1);
        expect(client.calls).toEqual([[302, 301], [300]]);
        expect(store.getUnknownSenders(GROUP_ID)).toEqual([{ senderId: "20002", messageId: 302 }]);
    });

    it("does not count a sender whose entity has no name, and asks for it again next time", async () => {
        store.insertMessages(GROUP_ID, [message(400, "30001")]);
        const nameless = inventedUser(30001, { firstName: undefined, username: undefined });
        const client = new SenderClient(new Map([[400, nameless]]));
        const target: ChatTarget = {
            chatId: GROUP_ID,
            peerId: GROUP_ID,
            kind: "group",
            chatType: "group",
            title: "Invented group",
            username: null,
            peer: GROUP_ID,
        };

        const learned = await backfillSenders(client, store, target);

        expect(learned).toBe(0);
        expect(store.getPeerByKey("30001")?.access_hash).toBe("77");
        expect(store.getUnknownSenders(GROUP_ID)).toEqual([{ senderId: "30001", messageId: 400 }]);
    });

    it("maps sender ids to names for a group, and gives nothing for a private chat", () => {
        store.upsertChat({ chat_id: GROUP_ID, chat_type: "group", title: "Invented group", username: null });
        store.upsertChat({ chat_id: "5001", chat_type: "user", title: "Invented person", username: null });
        store.upsertPeers([
            {
                peer_key: "5001",
                peer_id: "5001",
                peer_type: "user",
                kind: "user",
                display_name: "Invented Ada",
                username: null,
                access_hash: null,
            },
            {
                peer_key: "-100123456789",
                peer_id: "123456789",
                peer_type: "channel",
                kind: "channel",
                display_name: "Invented channel",
                username: null,
                access_hash: null,
            },
        ]);
        const rows = [
            { sender_id: "5001" },
            { sender_id: "-100123456789" },
            { sender_id: "5003" },
            { sender_id: null },
        ];

        expect(senderNamesForExport(store, GROUP_ID, rows)).toEqual(
            new Map([
                ["5001", "Invented Ada"],
                ["-100123456789", "Invented channel"],
            ])
        );
        expect(senderNamesForExport(store, "5001", rows)).toBeUndefined();
        expect(senderNamesForExport(store, "6001", rows)).toBeUndefined();
    });
});

describe("bareIdOfChatKey", () => {
    it("derives the bare id of a migrated chat without a peers row from its key and type", () => {
        const store = new TelegramHistoryStore();
        store.open(":memory:");

        expect([
            bareIdOfChatKey(store, "5001", "user"),
            bareIdOfChatKey(store, "-1005001", "channel"),
            bareIdOfChatKey(store, "-1001234567890", "group"),
            bareIdOfChatKey(store, "-1005005", "group"),
            bareIdOfChatKey(store, "-5001", "group"),
        ]).toEqual(["5001", "5001", undefined, undefined, "5001"]);
        store.upsertPeers([
            {
                peer_key: "-1005005",
                peer_id: "5005",
                peer_type: "channel",
                kind: "group",
                display_name: "Invented supergroup",
                username: null,
                access_hash: "12",
            },
        ]);
        expect(bareIdOfChatKey(store, "-1005005", "group")).toBe("5005");
        store.close();
    });
});
