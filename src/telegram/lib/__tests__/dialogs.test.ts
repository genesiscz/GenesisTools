import { describe, expect, it } from "bun:test";
import bigInt from "big-integer";
import { Api } from "telegram";
import {
    ALL_DIALOG_KINDS,
    addDistinctTargets,
    type ChatTarget,
    classifyDialog,
    type DialogLike,
    matchChatTarget,
    parseDialogKinds,
    targetFromContact,
} from "../dialogs";
import { TelegramHistoryStore } from "../TelegramHistoryStore";

const SELF_ID = "1000";

function userDialog(user: {
    id: number;
    firstName: string;
    bot?: boolean;
    self?: boolean;
    username?: string;
}): DialogLike {
    return {
        entity: new Api.User({
            id: bigInt(user.id),
            firstName: user.firstName,
            bot: user.bot,
            self: user.self,
            username: user.username,
        }),
        title: user.firstName,
        isUser: true,
        isGroup: false,
        isChannel: false,
    };
}

function groupDialog(id: number, title: string): DialogLike {
    return {
        entity: new Api.Chat({
            id: bigInt(id),
            title,
            photo: new Api.ChatPhotoEmpty(),
            participantsCount: 3,
            date: 1_700_000_000,
            version: 1,
        }),
        title,
        isUser: false,
        isGroup: true,
        isChannel: false,
    };
}

function channelDialog(
    id: number,
    title: string,
    options: { megagroup?: boolean; username?: string } = {}
): DialogLike {
    return {
        entity: new Api.Channel({
            id: bigInt(id),
            title,
            photo: new Api.ChatPhotoEmpty(),
            date: 1_700_000_000,
            megagroup: options.megagroup,
            username: options.username,
        }),
        title,
        isUser: false,
        isGroup: options.megagroup === true,
        isChannel: true,
    };
}

function target(overrides: Partial<ChatTarget> & Pick<ChatTarget, "chatId" | "title">): ChatTarget {
    return {
        kind: "private",
        chatType: "user",
        username: null,
        peer: overrides.chatId,
        peerId: overrides.chatId,
        ...overrides,
    };
}

describe("classifyDialog", () => {
    it("classifies a person, a bot and Saved Messages as users of three kinds", () => {
        const person = classifyDialog(userDialog({ id: 11, firstName: "Alice", username: "alice" }), SELF_ID);
        const bot = classifyDialog(userDialog({ id: 12, firstName: "Weather", bot: true }), SELF_ID);
        const saved = classifyDialog(userDialog({ id: 1000, firstName: "Me", self: true }), SELF_ID);

        expect(person).toMatchObject({
            chatId: "11",
            kind: "private",
            chatType: "user",
            title: "Alice",
            username: "alice",
        });
        expect(bot).toMatchObject({ chatId: "12", kind: "bot", chatType: "user", username: null });
        expect(saved).toMatchObject({ chatId: "1000", kind: "saved", chatType: "user", title: "Saved Messages" });
    });

    it("treats the self id as Saved Messages even without the self flag", () => {
        expect(classifyDialog(userDialog({ id: 1000, firstName: "Me" }), SELF_ID)?.kind).toBe("saved");
    });

    it("classifies a basic group, a supergroup and a channel, and keeps the entity as the peer", () => {
        const group = classifyDialog(groupDialog(21, "Book club"), SELF_ID);
        const supergroup = classifyDialog(channelDialog(22, "Neighbours", { megagroup: true }), SELF_ID);
        const channel = classifyDialog(channelDialog(23, "News", { username: "news_example" }), SELF_ID);

        expect(group).toMatchObject({
            chatId: "-21",
            peerId: "21",
            kind: "group",
            chatType: "group",
            title: "Book club",
        });
        expect(supergroup).toMatchObject({ chatId: "-10022", peerId: "22", kind: "group", chatType: "group" });
        expect(channel).toMatchObject({
            chatId: "-10023",
            peerId: "23",
            kind: "channel",
            chatType: "channel",
            username: "news_example",
        });
        expect(channel?.peer).toBeInstanceOf(Api.Channel);
    });

    it("returns null for a dialog without an entity", () => {
        expect(
            classifyDialog({ entity: undefined, title: "x", isUser: false, isGroup: false, isChannel: false }, SELF_ID)
        ).toBeNull();
    });
});

describe("parseDialogKinds", () => {
    it("reads all and comma lists", () => {
        expect([...parseDialogKinds("all")]).toEqual([...ALL_DIALOG_KINDS]);
        expect([...parseDialogKinds(" bot, group ")]).toEqual(["bot", "group"]);
    });

    it("throws on an unknown word and names the valid words", () => {
        expect(() => parseDialogKinds("bot,robots")).toThrow(
            'Unknown dialog kind "robots". Valid: all, private, bot, saved, group, channel'
        );
        expect(() => parseDialogKinds(" , ")).toThrow("--dialogs needs at least one kind");
    });
});

describe("matchChatTarget", () => {
    const targets = [
        target({ chatId: "11", title: "Alice", username: "alice" }),
        target({ chatId: "12", title: "Book club", kind: "group", chatType: "group" }),
        target({ chatId: "13", title: "book club", kind: "group", chatType: "group" }),
        target({ chatId: "14", title: "12" }),
    ];

    it("prefers an exact id over a title that looks like an id", () => {
        expect(matchChatTarget(targets, "12").map((match) => match.chatId)).toEqual(["12"]);
    });

    it("matches @username and a bare username without case", () => {
        expect(matchChatTarget(targets, "@Alice").map((match) => match.chatId)).toEqual(["11"]);
        expect(matchChatTarget(targets, "alice").map((match) => match.chatId)).toEqual(["11"]);
    });

    it("returns every chat with an ambiguous title", () => {
        expect(matchChatTarget(targets, "BOOK CLUB").map((match) => match.chatId)).toEqual(["12", "13"]);
    });

    it("returns nothing for an unknown query", () => {
        expect(matchChatTarget(targets, "nobody")).toEqual([]);
    });
});

describe("addDistinctTargets", () => {
    it("keeps a user and a channel that share a bare id, and drops a repeat of a watched contact", () => {
        const contact = target({ chatId: "5001", title: "Invented contact" });
        const sameUser = classifyDialog(userDialog({ id: 5001, firstName: "Invented contact" }), SELF_ID);
        const channel = classifyDialog(channelDialog(5001, "Invented news"), SELF_ID);
        const group = classifyDialog(groupDialog(5001, "Invented basic group"), SELF_ID);

        if (!sameUser || !channel || !group) {
            throw new Error("an invented dialog was not classified");
        }

        const targets = addDistinctTargets([contact], [sameUser, channel, group, channel]);

        expect(targets.map((each) => [each.chatId, each.peerId, each.chatType])).toEqual([
            ["5001", "5001", "user"],
            ["-1005001", "5001", "channel"],
            ["-5001", "5001", "group"],
        ]);
    });
});

describe("targetFromContact", () => {
    it("keeps the userId string as the peer and maps chatType to a kind", () => {
        const store = new TelegramHistoryStore();
        store.open(":memory:");
        const contact = targetFromContact(
            {
                userId: "31",
                displayName: "Bob",
                username: "bob",
            },
            store
        );
        store.close();

        expect(contact).toEqual({
            chatId: "31",
            peerId: "31",
            kind: "private",
            chatType: "user",
            title: "Bob",
            username: "bob",
            peer: "31",
        });
    });
});

describe("targetFromContact with a basic group and a user that share an id", () => {
    function storeWithPeers(): TelegramHistoryStore {
        const store = new TelegramHistoryStore();
        store.open(":memory:");
        store.upsertPeers([
            {
                peer_key: "21",
                peer_id: "21",
                peer_type: "user",
                kind: "user",
                display_name: "Invented Ada",
                username: null,
                access_hash: "77",
            },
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
        return store;
    }

    const base = { displayName: "Invented" };

    it("sends Telegram the group's typed peer and stores it under -<id>, and the user's id for the user", () => {
        const store = storeWithPeers();
        const group = targetFromContact({ ...base, userId: "21", chatType: "group" }, store);
        const user = targetFromContact({ ...base, userId: "21" }, store);
        store.close();

        expect(group?.chatId).toBe("-21");
        expect(group?.peer).toBeInstanceOf(Api.InputPeerChat);
        expect([user?.chatId, user?.peer]).toEqual(["21", "21"]);
    });

    it("gives no target to a group without a typed peers row, never the bare id", () => {
        const store = new TelegramHistoryStore();
        store.open(":memory:");
        const group = targetFromContact({ ...base, userId: "31", chatType: "group" }, store);
        store.close();

        expect(group).toBeNull();
    });
});
