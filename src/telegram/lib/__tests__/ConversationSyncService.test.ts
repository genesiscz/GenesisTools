import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bigInt from "big-integer";
import { Api } from "telegram";
import { ConversationSyncService, type SyncBatchEvent } from "../ConversationSyncService";
import { TelegramHistoryStore } from "../TelegramHistoryStore";
import { TGClient } from "../TGClient";

const CHAT_ID = "4242";
const NEWEST_DATE = 1_750_000_000;

/** Invented messages, newest first, one minute apart, as Telegram returns them. */
function inventMessages(count: number): Api.Message[] {
    return Array.from(
        { length: count },
        (_, index) =>
            new Api.Message({
                id: count - index,
                peerId: new Api.PeerUser({ userId: bigInt(CHAT_ID) }),
                date: NEWEST_DATE - index * 60,
                message: `invented message ${count - index}`,
            })
    );
}

interface ScriptedOptions {
    limit?: number;
    offsetDate?: number;
    minId?: number;
    maxId?: number;
}

/** Yields the scripted messages like iterMessages: newest first, below offsetDate, above minId. */
class ScriptedClient extends TGClient {
    constructor(private readonly messages: Api.Message[]) {
        super(1, "0".repeat(32));
    }

    override async *getMessages(_userId: string, options: ScriptedOptions = {}): AsyncGenerator<Api.Message> {
        let yielded = 0;

        for (const message of this.messages) {
            if (options.offsetDate !== undefined && message.date >= options.offsetDate) {
                continue;
            }

            if (options.minId !== undefined && message.id <= options.minId) {
                continue;
            }

            yield message;
            yielded++;

            if (options.limit !== undefined && yielded >= options.limit) {
                return;
            }
        }
    }
}

describe("ConversationSyncService batches", () => {
    let store: TelegramHistoryStore;
    let dbPath: string;

    beforeEach(() => {
        dbPath = join(tmpdir(), `telegram-sync-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
        store = new TelegramHistoryStore();
        store.open(dbPath);
    });

    afterEach(() => {
        store.close();

        if (existsSync(dbPath)) {
            unlinkSync(dbPath);
        }
    });

    it("calls onBatch once per stored batch with the batch's oldest and newest date", async () => {
        const messages = inventMessages(250);
        const service = new ConversationSyncService(new ScriptedClient(messages), store);
        const events: SyncBatchEvent[] = [];

        const result = await service.syncRange(
            CHAT_ID,
            new Date((NEWEST_DATE - 365 * 86_400) * 1000),
            new Date((NEWEST_DATE + 60) * 1000),
            { onBatch: (event) => events.push(event) }
        );

        expect(result.synced).toBe(250);
        expect(events.map((event) => event.stored)).toEqual([100, 100, 50]);
        expect(events.map((event) => event.newestDateUnix)).toEqual([
            NEWEST_DATE,
            NEWEST_DATE - 100 * 60,
            NEWEST_DATE - 200 * 60,
        ]);
        expect(events.map((event) => event.oldestDateUnix)).toEqual([
            NEWEST_DATE - 99 * 60,
            NEWEST_DATE - 199 * 60,
            NEWEST_DATE - 249 * 60,
        ]);
        expect(events.every((event) => event.chatId === CHAT_ID)).toBe(true);
    });

    it("counts only new rows in a batch when the messages are stored already", async () => {
        const messages = inventMessages(120);
        const service = new ConversationSyncService(new ScriptedClient(messages), store);
        await service.syncLatest(CHAT_ID, { limit: 120 });
        const events: SyncBatchEvent[] = [];

        await service.syncLatest(CHAT_ID, { onBatch: (event) => events.push(event) });

        expect(events).toEqual([]);

        store.setLastSyncedId(CHAT_ID, 0);
        await service.syncLatest(CHAT_ID, { limit: 120, onBatch: (event) => events.push(event) });

        expect(events.map((event) => event.stored)).toEqual([0, 0]);
    });
});
