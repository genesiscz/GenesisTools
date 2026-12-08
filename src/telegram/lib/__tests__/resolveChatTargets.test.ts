import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bigInt from "big-integer";
import { Api } from "telegram";
import type { EntityLike } from "telegram/define";
import { Dialog } from "telegram/tl/custom/dialog";
import { resolveChatTargets, typedPeerOfContact } from "../dialogs";
import { TelegramHistoryStore } from "../TelegramHistoryStore";
import { TGClient } from "../TGClient";

const CHAT_ID = "8001";

function inventedUser(id: string, accessHash: number): Api.User {
    return new Api.User({ id: bigInt(id), firstName: `Invented${id}`, accessHash: bigInt(accessHash), bot: true });
}

/** A dialog list of these users; it counts the dialog list reads and the peer checks, and refuses every check with refusal. */
class DialogClient extends TGClient {
    dialogReads = 0;
    readonly checked: EntityLike[] = [];

    constructor(
        private readonly users: Api.User[],
        private readonly refusal: string | null = null
    ) {
        super(1, "0".repeat(32));
    }

    override async getMe(): Promise<Api.User> {
        return new Api.User({ id: bigInt(1), self: true, firstName: "Invented self", accessHash: bigInt(1) });
    }

    override async getDialogs(): Promise<Dialog[]> {
        this.dialogReads++;
        return this.users.map((user) => {
            const peer = new Api.PeerUser({ userId: user.id });
            return new Dialog(
                this.raw,
                new Api.Dialog({
                    peer,
                    topMessage: 1,
                    readInboxMaxId: 0,
                    readOutboxMaxId: 0,
                    unreadCount: 0,
                    unreadMentionsCount: 0,
                    unreadReactionsCount: 0,
                    notifySettings: new Api.PeerNotifySettings({}),
                }),
                new Map([[user.id.toString(), user]]),
                new Api.Message({ id: 1, peerId: peer, date: 1_700_000_000, message: "" })
            );
        });
    }

    override async getMessageCount(peer: EntityLike): Promise<number> {
        this.checked.push(peer);

        if (this.refusal) {
            throw new Error(this.refusal);
        }

        return 3;
    }
}

describe("resolveChatTargets", () => {
    let store: TelegramHistoryStore;
    let dbPath: string;

    beforeEach(() => {
        dbPath = join(tmpdir(), `telegram-resolve-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
        store = new TelegramHistoryStore();
        store.open(dbPath);
        store.upsertChat({ chat_id: CHAT_ID, chat_type: "user", title: "Invented chat", username: "invented_bot" });
    });

    afterEach(() => {
        store.close();

        if (existsSync(dbPath)) {
            unlinkSync(dbPath);
        }
    });

    it("takes a numeric id with a stored peer without reading the dialog list", async () => {
        store.upsertPeers([
            {
                peer_key: CHAT_ID,
                peer_id: CHAT_ID,
                peer_type: "user",
                kind: "user",
                display_name: "Invented",
                username: null,
                access_hash: "99",
            },
        ]);
        const client = new DialogClient([inventedUser(CHAT_ID, 123)]);

        const { targets, failure } = await resolveChatTargets(client, store, [CHAT_ID], undefined);

        expect(failure).toBeNull();
        expect(client.dialogReads).toBe(0);
        expect(client.checked).toHaveLength(1);
        expect(targets).toHaveLength(1);
        expect(targets[0]).toMatchObject({
            chatId: CHAT_ID,
            kind: "private",
            chatType: "user",
            title: "Invented chat",
        });
        const peer = targets[0].peer;
        expect(peer).toBeInstanceOf(Api.InputPeerUser);
        expect(peer instanceof Api.InputPeerUser && [peer.userId.toString(), peer.accessHash.toString()]).toEqual([
            CHAT_ID,
            "99",
        ]);
    });

    it("reads the dialog list once when Telegram refuses the stored peer, and stores the fresh hash", async () => {
        store.upsertPeers([
            {
                peer_key: CHAT_ID,
                peer_id: CHAT_ID,
                peer_type: "user",
                kind: "user",
                display_name: "Invented",
                username: null,
                access_hash: "99",
            },
        ]);
        const client = new DialogClient(
            [inventedUser(CHAT_ID, 123)],
            "400: PEER_ID_INVALID (caused by messages.Search)"
        );

        const { targets, failure } = await resolveChatTargets(client, store, [CHAT_ID], undefined);

        expect(failure).toBeNull();
        expect(client.dialogReads).toBe(1);
        expect(targets.map((target) => target.chatId)).toEqual([CHAT_ID]);
        expect(targets[0].peer).toBeInstanceOf(Api.User);
        expect(store.getPeerByKey(CHAT_ID)?.access_hash).toBe("123");
    });

    it("reads the dialog list for an id without a peers row, a username and a kind list", async () => {
        const client = new DialogClient([inventedUser(CHAT_ID, 123)]);

        const byId = await resolveChatTargets(client, store, [CHAT_ID], undefined);
        expect(byId.targets.map((target) => target.chatId)).toEqual([CHAT_ID]);
        expect(client.dialogReads).toBe(1);
        expect(client.checked).toHaveLength(0);

        const byName = await resolveChatTargets(client, store, ["@Invented8001x"], undefined);
        expect(byName.failure).toEqual({ query: "@Invented8001x", matches: [] });
        expect(client.dialogReads).toBe(2);

        const byKind = await resolveChatTargets(client, store, [CHAT_ID], new Set(["bot"]));
        expect(byKind.targets.map((target) => target.chatId)).toEqual([CHAT_ID]);
        expect(client.dialogReads).toBe(3);
        expect(client.checked).toHaveLength(0);
    });

    it("leaves a bare id that a user and a channel share to the dialog list, and takes the marked id directly", async () => {
        store.upsertPeers([
            {
                peer_key: CHAT_ID,
                peer_id: CHAT_ID,
                peer_type: "user",
                kind: "user",
                display_name: "Invented",
                username: null,
                access_hash: "99",
            },
            {
                peer_key: `-100${CHAT_ID}`,
                peer_id: CHAT_ID,
                peer_type: "channel",
                kind: "channel",
                display_name: "Invented News",
                username: null,
                access_hash: "98",
            },
        ]);
        const client = new DialogClient([inventedUser(CHAT_ID, 123)]);

        await resolveChatTargets(client, store, [CHAT_ID], undefined);
        expect([client.dialogReads, client.checked.length]).toEqual([1, 0]);

        const marked = await resolveChatTargets(client, store, [`-100${CHAT_ID}`], undefined);
        expect(client.dialogReads).toBe(1);
        expect(marked.targets.map((target) => [target.chatId, target.peerId, target.chatType])).toEqual([
            [`-100${CHAT_ID}`, CHAT_ID, "channel"],
        ]);
        expect(marked.targets[0].peer).toBeInstanceOf(Api.InputPeerChannel);
    });

    it("settles an unresolved bare id when the dialog list shows it is a user's", async () => {
        const db = (store as unknown as { db: Database }).db;
        store.listUnresolvedChats();
        db.run("INSERT INTO unresolved_chats (chat_id, recorded_at_unix) VALUES (?, 0)", [CHAT_ID]);

        await resolveChatTargets(new DialogClient([inventedUser(CHAT_ID, 123)]), store, [CHAT_ID], undefined);

        expect(store.listUnresolvedChats()).toEqual([]);
    });

    it("throws an error that is not a refusal of the peer", async () => {
        store.upsertPeers([
            {
                peer_key: CHAT_ID,
                peer_id: CHAT_ID,
                peer_type: "user",
                kind: "user",
                display_name: "Invented",
                username: null,
                access_hash: "99",
            },
        ]);
        const client = new DialogClient([], "invented network failure");

        await expect(resolveChatTargets(client, store, [CHAT_ID], undefined)).rejects.toThrow(
            "invented network failure"
        );
        expect(client.dialogReads).toBe(0);
    });
});

/** A dialog list that holds a user and a basic group with the same bare id. */
class SharedIdClient extends TGClient {
    dialogReads = 0;

    constructor(private readonly id: number) {
        super(1, "0".repeat(32));
    }

    override async getMe(): Promise<Api.User> {
        return new Api.User({ id: bigInt(1), self: true, firstName: "Invented self", accessHash: bigInt(1) });
    }

    override async getDialogs(): Promise<Dialog[]> {
        this.dialogReads++;
        const user = new Api.User({ id: bigInt(this.id), firstName: "Invented Ada", accessHash: bigInt(55) });
        const group = new Api.Chat({
            id: bigInt(this.id),
            title: "Invented basic group",
            photo: new Api.ChatPhotoEmpty(),
            participantsCount: 3,
            date: 1_700_000_000,
            version: 1,
        });
        const dialog = (peer: Api.TypePeer, entities: Map<string, Api.User | Api.Chat>) =>
            new Dialog(
                this.raw,
                new Api.Dialog({
                    peer,
                    topMessage: 1,
                    readInboxMaxId: 0,
                    readOutboxMaxId: 0,
                    unreadCount: 0,
                    unreadMentionsCount: 0,
                    unreadReactionsCount: 0,
                    notifySettings: new Api.PeerNotifySettings({}),
                }),
                entities,
                new Api.Message({ id: 1, peerId: peer, date: 1_700_000_000, message: "" })
            );

        return [
            dialog(new Api.PeerUser({ userId: user.id }), new Map([[user.id.toString(), user]])),
            dialog(new Api.PeerChat({ chatId: group.id }), new Map([[`-${group.id.toString()}`, group]])),
        ];
    }
}

describe("typedPeerOfContact", () => {
    it("reads the dialog list once and asks Telegram for a watched basic group with its typed peer, not the user's id", async () => {
        const store = new TelegramHistoryStore();
        store.open(":memory:");
        const client = new SharedIdClient(21);

        const group = await typedPeerOfContact(client, store, {
            userId: "21",
            displayName: "Invented",
            chatType: "group",
        });
        const user = await typedPeerOfContact(client, store, { userId: "21", displayName: "Invented Ada" });

        expect(group).toBeInstanceOf(Api.InputPeerChat);
        expect(store.chatIdOfContact({ userId: "21", chatType: "group" })).toBe("-21");
        expect(user).toBe("21");
        expect(client.dialogReads).toBe(1);
        store.close();
    });
});
