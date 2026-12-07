import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExportIndex, exportAllChats } from "../bulk-export";
import { TelegramHistoryStore } from "../TelegramHistoryStore";
import type { SerializedMessage } from "../TelegramMessage";

function invented(id: number, iso: string): SerializedMessage {
    const date = new Date(iso);
    return {
        id,
        senderId: undefined,
        text: `invented message ${id}`,
        mediaDescription: undefined,
        isOutgoing: id % 2 === 0,
        date: date.toISOString(),
        dateUnix: date.getTime() / 1000,
    };
}

describe("exportAllChats", () => {
    let store: TelegramHistoryStore;
    let root: string;
    let dir: string;

    beforeEach(() => {
        store = new TelegramHistoryStore();
        store.open(":memory:");
        root = mkdtempSync(join(tmpdir(), "telegram-bulk-export-"));
        dir = join(root, "out");
    });

    afterEach(() => {
        store.close();
        rmSync(root, { recursive: true, force: true });
    });

    it("writes one file per chat with messages in the range and an index.json that lists them", async () => {
        store.upsertChat({ chat_id: "101", chat_type: "user", title: "Žluťoučký Kůň", username: "invented_horse" });
        store.upsertChat({ chat_id: "202", chat_type: "group", title: "Invented Group", username: null });
        store.insertMessages("101", [
            invented(1, "2026-03-01T10:00:00Z"),
            invented(2, "2026-03-02T10:00:00Z"),
            invented(3, "2026-05-01T10:00:00Z"),
        ]);
        store.insertMessages("202", [invented(1, "2026-01-01T10:00:00Z")]);
        store.insertMessages("303", [invented(1, "2026-03-05T10:00:00Z")]);
        const since = new Date("2026-02-01T00:00:00Z");
        const until = new Date("2026-04-01T00:00:00Z");

        const index = await exportAllChats(store, { dir, format: "md", since, until });

        expect(readdirSync(dir).sort()).toEqual(["101-Zlutoucky-Kun.md", "303.md", "index.json"]);
        expect((await Bun.file(join(dir, "index.json")).json()) as ExportIndex).toEqual(index);
        expect(index).toMatchObject({ version: 1, format: "md" });
        expect(Date.parse(index.since ?? "")).toBe(since.getTime());
        expect(Date.parse(index.until ?? "")).toBe(until.getTime());
        expect(index.chats).toEqual([
            {
                chatId: "101",
                title: "Žluťoučký Kůň",
                chatType: "user",
                username: "invented_horse",
                messages: 2,
                first: "2026-03-01T10:00:00.000Z",
                last: "2026-03-02T10:00:00.000Z",
                file: "101-Zlutoucky-Kun.md",
            },
            {
                chatId: "303",
                title: "303",
                chatType: null,
                username: null,
                messages: 1,
                first: "2026-03-05T10:00:00.000Z",
                last: "2026-03-05T10:00:00.000Z",
                file: "303.md",
            },
        ]);

        const md = await Bun.file(join(dir, "101-Zlutoucky-Kun.md")).text();
        expect(md.startsWith("# Žluťoučký Kůň\n")).toBe(true);
        expect(md.match(/^- /gm)?.length).toBe(2);
    });

    it("streams a chat in pages without skipping or repeating the messages of one second across a page edge", async () => {
        const messages = Array.from({ length: 2500 }, (_, index) =>
            invented(index + 1, new Date(Date.UTC(2026, 2, 1, 0, 0, Math.floor(index / 3))).toISOString())
        );
        store.insertMessages("404", messages);

        const index = await exportAllChats(store, { dir, format: "txt" });
        const lines = (await Bun.file(join(dir, "404.txt")).text()).split("\n");

        expect(index.chats.map((chat) => chat.messages)).toEqual([2500]);
        expect(lines.length).toBe(2500);
        expect(new Set(lines.map((line) => line.replace(/^.*: /, ""))).size).toBe(2500);
        expect(readdirSync(dir).sort()).toEqual(["404.txt", "index.json"]);
    });

    it("writes an index with no chats when no chat has messages in the range", async () => {
        store.insertMessages("101", [invented(1, "2026-03-01T10:00:00Z")]);

        const index = await exportAllChats(store, { dir, format: "json", since: new Date("2027-01-01T00:00:00Z") });

        expect(index.chats).toEqual([]);
        expect(readdirSync(dir)).toEqual(["index.json"]);
    });

    it("leaves no file of the chat behind when a later page fails", async () => {
        store.insertMessages(
            "505",
            Array.from({ length: 2500 }, (_, i) =>
                invented(i + 1, new Date(Date.UTC(2026, 2, 1, 0, 0, i)).toISOString())
            )
        );
        const firstPage = store.getMessagesPage.bind(store);
        let calls = 0;
        store.getMessagesPage = (chatId, options) => {
            calls++;

            if (calls > 1) {
                throw new Error("invented read failure");
            }

            return firstPage(chatId, options);
        };

        await expect(exportAllChats(store, { dir, format: "txt" })).rejects.toThrow("invented read failure");
        expect(readdirSync(dir)).toEqual([]);
    });

    it("keeps the previous export's files and index when a later chat of the next export fails", async () => {
        store.insertMessages("101", [invented(1, "2026-03-01T10:00:00Z")]);
        store.insertMessages("202", [invented(1, "2026-03-02T10:00:00Z")]);
        await exportAllChats(store, { dir, format: "txt" });
        const before = readdirSync(dir)
            .sort()
            .map((name) => [name, readFileSync(join(dir, name), "utf8")]);

        store.insertMessages("101", [invented(2, "2026-03-03T10:00:00Z")]);
        const page = store.getMessagesPage.bind(store);
        store.getMessagesPage = (chatId, options) => {
            if (chatId === "202") {
                throw new Error("invented read failure");
            }

            return page(chatId, options);
        };

        await expect(exportAllChats(store, { dir, format: "txt" })).rejects.toThrow("invented read failure");
        const after = readdirSync(dir)
            .sort()
            .map((name) => [name, readFileSync(join(dir, name), "utf8")]);
        expect(after).toEqual(before);
    });
});
