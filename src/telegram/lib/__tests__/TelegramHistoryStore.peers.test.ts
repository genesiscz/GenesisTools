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
    return { peer_id: peerId, kind: "user", display_name: displayName, username: null, access_hash: null, ...fields };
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

        expect(store.getPeer("5001")).toMatchObject({
            kind: "user",
            display_name: "Invented Ada",
            username: "invented_ada",
            access_hash: "123",
        });

        store.upsertPeers([user("5001", "Invented Ada Two", { access_hash: "456" })]);

        expect(store.getPeer("5001")).toMatchObject({ display_name: "Invented Ada Two", access_hash: "456" });
        expect(store.getPeer("5999")).toBeNull();
    });

    it("lists one newest message per sender without a peers row", () => {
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
            {
                peer_id: "7000000001",
                kind: "channel",
                display_name: "Invented Channel",
                username: null,
                access_hash: "9",
            },
        ]);

        expect(store.getUnknownSenders(CHAT_ID)).toEqual([
            { senderId: "-4242", messageId: 7 },
            { senderId: "5001", messageId: 3 },
        ]);
    });

    it("returns the names of the ids that have a named peers row", () => {
        store.upsertPeers([user("5001", "Invented Ada"), user("5002", "")]);

        const names = store.getPeerNames(["5001", "5002", "5003", "5001"]);

        expect([...names.entries()]).toEqual([["5001", "Invented Ada"]]);
    });
});
