import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PeerInput, TelegramHistoryStore } from "../TelegramHistoryStore";
import type { SerializedMessage } from "../TelegramMessage";

const CHAT_ID = "9001";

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

function user(peerId: string, displayName: string, fields: Partial<PeerInput> = {}): PeerInput {
    return {
        peer_key: peerId,
        peer_id: peerId,
        peer_type: "user",
        kind: "user",
        display_name: displayName,
        username: null,
        access_hash: null,
        ...fields,
    };
}

function channel(peerId: string, displayName: string, accessHash: string | null): PeerInput {
    return {
        peer_key: `-100${peerId}`,
        peer_id: peerId,
        peer_type: "channel",
        kind: "channel",
        display_name: displayName,
        username: null,
        access_hash: accessHash,
    };
}

describe("TelegramHistoryStore peers", () => {
    let store: TelegramHistoryStore;
    let dbPath: string;

    beforeEach(() => {
        dbPath = join(tmpdir(), `telegram-peers-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
        store = new TelegramHistoryStore();
        store.open(dbPath);
    });

    afterEach(() => {
        store.close();

        if (existsSync(dbPath)) {
            unlinkSync(dbPath);
        }
    });

    it("never replaces a stored access hash with null or a stored name with an empty one", () => {
        store.upsertPeers([user("5001", "Invented Ada", { username: "invented_ada", access_hash: "123" })]);
        store.upsertPeers([user("5001", "")]);

        expect(store.getPeerByKey("5001")).toMatchObject({
            kind: "user",
            display_name: "Invented Ada",
            username: "invented_ada",
            access_hash: "123",
        });

        store.upsertPeers([user("5001", "Invented Ada Two", { access_hash: "456" })]);

        expect(store.getPeerByKey("5001")).toMatchObject({ display_name: "Invented Ada Two", access_hash: "456" });
        expect(store.getPeerByKey("5999")).toBeNull();
    });

    it("keeps a user and a channel with the same bare id as two rows", () => {
        store.upsertPeers([user("5001", "Invented Ada", { access_hash: "1" }), channel("5001", "Invented News", "2")]);

        expect(store.getPeersById("5001").map((row) => [row.peer_key, row.peer_type, row.display_name])).toEqual([
            ["-1005001", "channel", "Invented News"],
            ["5001", "user", "Invented Ada"],
        ]);
        expect(store.getPeerNames(["5001", "-1005001"])).toEqual(
            new Map([
                ["5001", "Invented Ada"],
                ["-1005001", "Invented News"],
            ])
        );
    });

    it("stores a user and a channel that share a bare id as two chats under their marked ids", () => {
        store.upsertChat({ chat_id: "5001", chat_type: "user", title: "Invented", username: null });
        store.upsertChat({ chat_id: "-1005001", chat_type: "channel", title: "Invented News", username: null });
        store.insertMessages("5001", [message(1, "5001")]);
        store.insertMessages("-1005001", [message(1, "-1005001"), message(2, "-1005001")]);

        expect(store.getChat("5001")).toMatchObject({ chat_type: "user", title: "Invented" });
        expect(store.getChat("-1005001")).toMatchObject({ chat_type: "channel", title: "Invented News" });
        expect([store.countMessages("5001", {}), store.countMessages("-1005001", {})]).toEqual([1, 2]);
    });

    it("stores a watched group under the marked id that already has rows, else as a supergroup", () => {
        expect(store.chatIdOfContact({ userId: "5001", chatType: "user" })).toBe("5001");
        expect(store.chatIdOfContact({ userId: "6001", chatType: "channel" })).toBe("-1006001");
        expect(store.chatIdOfContact({ userId: "7001", chatType: "group" })).toBe("-1007001");

        store.upsertChat({ chat_id: "-8001", chat_type: "group", title: "Invented basic group", username: null });
        expect(store.chatIdOfContact({ userId: "8001", chatType: "group" })).toBe("-8001");
    });

    it("never gives a watched group or channel the bare id of a user's rows, and keeps a group and a channel of one id apart", () => {
        store.insertMessages("5001", [message(1, "5001")]);

        expect(store.chatIdOfContact({ userId: "5001", chatType: "channel" })).toBe("-1005001");
        expect(store.resolveContactChatId({ userId: "5001", chatType: "group" })).toEqual({
            chatId: "-1005001",
            known: false,
        });

        store.upsertChat({ chat_id: "-22", chat_type: "group", title: "Invented basic group", username: null });
        expect(store.chatIdOfContact({ userId: "22", chatType: "group" })).toBe("-22");
        expect(store.chatIdOfContact({ userId: "22", chatType: "channel" })).toBe("-10022");
    });

    it("does not take a broadcast channel's rows as the key of a watched group with the same id", () => {
        store.upsertChat({ chat_id: "-10044", chat_type: "channel", title: "Invented News", username: null });

        expect(store.resolveContactChatId({ userId: "44", chatType: "group" })).toEqual({
            chatId: "-10044",
            known: false,
        });

        store.upsertChat({ chat_id: "-44", chat_type: "group", title: "Invented basic group", username: null });
        expect(store.resolveContactChatId({ userId: "44", chatType: "group" })).toEqual({ chatId: "-44", known: true });
    });

    it("reads the rows again after a dialog list stores the peers that change a cached group id", () => {
        store.insertMessages("-10044", [message(1, "5001")]);
        expect(store.chatIdOfContact({ userId: "44", chatType: "group" })).toBe("-10044");

        store.upsertPeers([
            channel("44", "Invented News", "98"),
            {
                peer_key: "-44",
                peer_id: "44",
                peer_type: "chat",
                kind: "group",
                display_name: "Invented basic group",
                username: null,
                access_hash: null,
            },
        ]);

        expect(store.resolveContactChatId({ userId: "44", chatType: "group" })).toEqual({ chatId: "-44", known: true });
    });

    it("settles a guessed group once a dialog list stored its peer", () => {
        expect(store.resolveContactChatId({ userId: "21", chatType: "group" }).known).toBe(false);
        store.upsertPeers([
            {
                peer_key: "-21",
                peer_id: "21",
                peer_type: "chat",
                kind: "group",
                display_name: "Invented basic group",
                username: null,
                access_hash: null,
            },
        ]);

        expect(store.resolveContactChatId({ userId: "21", chatType: "group" })).toEqual({ chatId: "-21", known: true });
    });

    it("lists one newest message per sender without a named peers row", () => {
        store.insertMessages(CHAT_ID, [
            message(1, "5001"),
            message(2, "5002"),
            message(3, "5001"),
            message(4, "5003"),
            message(5, "-1007000000001"),
            message(6, undefined),
            message(7, "-4242"),
        ]);
        store.markMessageDeleted(CHAT_ID, 4);
        store.insertMessages("9002", [message(8, "5004")]);
        store.upsertPeers([
            user("5002", "Invented Bob"),
            channel("7000000001", "Invented Channel", "9"),
            user("5001", ""),
        ]);

        expect(store.getUnknownSenders(CHAT_ID)).toEqual([
            { senderId: "-4242", messageId: 7 },
            { senderId: "5001", messageId: 3 },
        ]);
        expect(
            store.getOlderSenderMessages(CHAT_ID, [
                { senderId: "5001", messageId: 3 },
                { senderId: "5002", messageId: 2 },
                { senderId: "-4242", messageId: 7 },
            ])
        ).toEqual([{ senderId: "5001", messageId: 1 }]);
    });

    it("returns the names of the ids that have a named peers row", () => {
        store.upsertPeers([user("5001", "Invented Ada"), user("5002", "")]);

        const names = store.getPeerNames(["5001", "5002", "5003", "5001"]);

        expect([...names.entries()]).toEqual([["5001", "Invented Ada"]]);
    });
});
