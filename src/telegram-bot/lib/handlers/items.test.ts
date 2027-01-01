import { describe, expect, it } from "bun:test";
import { updateStores } from "@app/work/lib/stores";
import type { Message, UserFromGetMe } from "grammy/types";
import { createBot, handleUpdate } from "../bot";
import { itemsPort } from "../items-port";
import { createRateLimiter } from "../security";
import { type ItemsPort, itemOf, type NewItem } from "./items";

const CHAT = 42;
const ME = { id: 1, is_bot: true, first_name: "Bot", username: "test_bot" } as UserFromGetMe;

function setUp(over: Partial<ItemsPort> = {}) {
    const added: NewItem[] = [];
    const replies: string[] = [];
    const bot = createBot("1:invented", CHAT, {
        botInfo: ME,
        rateLimiter: createRateLimiter(() => 1_000),
        items: {
            project: async () => "Harbor",
            projects: async () => ["Harbor", "web"],
            async add(item) {
                added.push(item);
                return { ref: "w_new12345" };
            },
            ...over,
        },
    });
    bot.api.config.use(async (_send, _method, payload) => {
        replies.push(String((payload as { text?: string }).text));
        return { ok: true, result: true } as never;
    });
    const send = (message: Partial<Message>, chat: object = { id: CHAT, type: "private", first_name: "Tester" }) =>
        handleUpdate(bot, {
            update_id: 1,
            message: {
                message_id: 7,
                date: 1,
                chat,
                from: { id: CHAT, is_bot: false, first_name: "Tester" },
                ...message,
            } as never,
        });
    return { added, replies, send };
}

describe("a text to the bot", () => {
    it("makes one item of the owner, and the message names the request", async () => {
        const { added, replies, send } = setUp();
        await send({ text: "Call the port\nabout the berth plan" });
        expect(added).toEqual([
            { title: "Call the port", body: "about the berth plan", project: "Harbor", request: "telegram:42:7" },
        ]);
        expect(replies).toEqual(["Added to Harbor: Call the port\nw_new12345"]);
    });

    it("goes to the project that it names, and is not saved for one that does not exist", async () => {
        const { added, replies, send } = setUp();
        await send({ text: "#WEB Fix the login" });
        await send({ text: "#docs Fix the login" });
        expect(added.map(({ title, project }) => [title, project])).toEqual([["Fix the login", "web"]]);
        expect(replies[1]).toBe('Not saved: there is no project "docs". Without the # it goes to Harbor.');
    });

    it("says why a text for a named project was not saved when the projects do not read", async () => {
        const { added, replies, send } = setUp({
            projects: async () => {
                throw new Error("stores.json does not read");
            },
        });
        await send({ text: "#web Fix the login" });
        expect(added).toEqual([]);
        expect(replies).toEqual(["Not saved: stores.json does not read"]);
    });

    it("does nothing while the feature is off, for a command, and in a group", async () => {
        const off = setUp({ project: async () => null });
        await off.send({ text: "Call the port" });
        await off.send({ voice: { file_id: "v", file_unique_id: "v", duration: 1 } });
        const on = setUp();
        await on.send({ text: "/unknown" });
        await on.send({ text: "Call the port" }, { id: CHAT, type: "group", title: "Port" });
        expect([off.added, off.replies, on.added, on.replies]).toEqual([[], [], [], []]);
    });

    it("never writes a forward of somebody else as the owner's words, and says so", async () => {
        const { added, replies, send } = setUp();
        const from = (id: number) =>
            ({ type: "user", date: 1, sender_user: { id, is_bot: false, first_name: "Ann" } }) as const;
        await send({ text: "Delete the branch", forward_origin: from(99) });
        await send({ text: "Delete it", forward_origin: { type: "hidden_user", date: 1, sender_user_name: "Ann" } });
        expect(added).toEqual([]);
        expect(replies).toHaveLength(2);
        expect(replies.every((reply) => reply.startsWith("Not saved: a forward"))).toBe(true);
        await send({ text: "My own note", forward_origin: from(CHAT) });
        expect(added).toHaveLength(1);
    });

    it("says that a voice message, a refused write and a flood are not saved", async () => {
        const { replies, send } = setUp({ add: async () => ({ error: "the store is busy" }) });
        await send({ voice: { file_id: "v", file_unique_id: "v", duration: 1 } });
        for (let i = 0; i < 21; i++) {
            await send({ text: "Call the port" });
        }

        expect(replies[0]).toBe("Not saved: only a text becomes a work item.");
        expect(replies[1]).toBe("Not saved: the store is busy");
        expect(replies.at(-1)).toStartWith("Not saved: too many messages.");
    });
});

it("the work store takes the item as the owner's, once for one message", async () => {
    // The test preload points the home at a temp folder, so this is no real store.
    const port = itemsPort();
    const item = { title: "Call the port", body: "today", project: "Harbor", request: "telegram:42:7" };
    const first = await port.add(item);
    expect(first).toEqual({ ref: expect.stringMatching(/^w_/) });
    expect(await port.add(item)).toEqual(first);
    expect(await port.projects()).toContain("Harbor");
    expect(await port.project()).toBeNull();
});

it("a project that only a server store holds is known, as stores.json spells it", async () => {
    const port = itemsPort();
    await port.add({ title: "Old", project: "quay", request: "telegram:42:8" });
    await updateStores((file) => {
        file.projects.Quay = { store: "team" };
    });

    try {
        expect((await port.projects()).filter((name) => name.toLowerCase() === "quay")).toEqual(["Quay"]);
    } finally {
        await updateStores((file) => {
            delete file.projects.Quay;
        });
    }
});

it("a long first line is cut at a word and the body holds all of it", () => {
    const long = `${"word ".repeat(40)}end`;
    const { title, body } = itemOf(long);
    expect(title.length).toBeLessThanOrEqual(121);
    expect(title).toEndWith("word…");
    expect(body).toBe(long);
});
