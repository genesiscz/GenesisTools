import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bigInt from "big-integer";
import { Api } from "telegram";
import { ConversationSyncService, type SyncBatchEvent } from "../ConversationSyncService";
import { SyncRangePlanner } from "../SyncRangePlanner";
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

/** Yields the scripted messages like iterMessages: newest first, below offsetDate, below maxId, above minId. */
class ScriptedClient extends TGClient {
    readonly offsetDates: Array<number | undefined> = [];
    readonly maxIds: Array<number | undefined> = [];

    /** failures: one per call, in order; each throws after that many yielded messages. */
    constructor(
        private readonly messages: Api.Message[],
        private readonly failures: Array<{ after: number; message: string }> = []
    ) {
        super(1, "0".repeat(32));
    }

    override async *getMessages(_userId: string, options: ScriptedOptions = {}): AsyncGenerator<Api.Message> {
        this.offsetDates.push(options.offsetDate);
        this.maxIds.push(options.maxId);
        const failure = this.failures.shift();
        let yielded = 0;

        for (const message of this.messages) {
            if (options.offsetDate !== undefined && message.date >= options.offsetDate) {
                continue;
            }

            if (options.minId !== undefined && message.id <= options.minId) {
                continue;
            }

            if (options.maxId !== undefined && message.id >= options.maxId) {
                continue;
            }

            if (failure && yielded >= failure.after) {
                throw new Error(failure.message);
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

    it("stores the sender entity of each fetched message as a peer", async () => {
        const messages = inventMessages(3);
        messages[0]._sender = new Api.User({ id: bigInt(5001), firstName: "Invented", accessHash: bigInt(77) });
        const service = new ConversationSyncService(new ScriptedClient(messages), store);

        await service.syncLatest(CHAT_ID, { limit: 3 });

        expect(store.getPeerByKey("5001")).toMatchObject({ kind: "user", display_name: "Invented", access_hash: "77" });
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

    it("records a segment per stored batch, so a run that fails after 250 messages resumes with only the rest", async () => {
        const messages = inventMessages(400);
        const sinceUnix = NEWEST_DATE - 365 * 86_400;
        const untilUnix = NEWEST_DATE + 60;
        const since = new Date(sinceUnix * 1000);
        const until = new Date(untilUnix * 1000);
        const oldestStored = NEWEST_DATE - 249 * 60;
        const failing = new ConversationSyncService(
            new ScriptedClient(messages, [{ after: 250, message: "invented network failure" }]),
            store
        );

        await expect(failing.syncRange(CHAT_ID, since, until)).rejects.toThrow("invented network failure");

        expect(store.countMessages(CHAT_ID, { includeDeleted: true })).toBe(250);
        expect(SyncRangePlanner.plan(store.getSyncSegments(CHAT_ID), sinceUnix, untilUnix)).toEqual([
            { from: sinceUnix, to: oldestStored + 1 },
        ]);

        const rerunClient = new ScriptedClient(messages);
        const result = await new ConversationSyncService(rerunClient, store).syncRange(CHAT_ID, since, until);

        expect([rerunClient.offsetDates, rerunClient.maxIds]).toEqual([[undefined], [151]]);
        expect(result.synced).toBe(150);
        expect(store.countMessages(CHAT_ID, { includeDeleted: true })).toBe(400);
        expect(SyncRangePlanner.plan(store.getSyncSegments(CHAT_ID), sinceUnix, untilUnix)).toEqual([]);
    });

    it("retries a flood wait and resumes below the messages it stored", async () => {
        const messages = inventMessages(300);
        const client = new ScriptedClient(messages, [{ after: 150, message: "FLOOD_WAIT_0" }]);
        const untilUnix = NEWEST_DATE + 60;

        const result = await new ConversationSyncService(client, store).syncRange(
            CHAT_ID,
            new Date((NEWEST_DATE - 86_400) * 1000),
            new Date(untilUnix * 1000)
        );

        expect(result.synced).toBe(300);
        expect([client.offsetDates, client.maxIds]).toEqual([
            [untilUnix, undefined],
            [undefined, 151],
        ]);
    });

    it("spends the limit of a flood-wait retry on new messages only", async () => {
        const messages = inventMessages(300);
        const client = new ScriptedClient(messages, [{ after: 150, message: "FLOOD_WAIT_0" }]);

        const result = await new ConversationSyncService(client, store).syncRange(
            CHAT_ID,
            new Date((NEWEST_DATE - 86_400) * 1000),
            new Date((NEWEST_DATE + 60) * 1000),
            { limit: 200 }
        );

        expect(result.synced).toBe(200);
        expect(store.countMessages(CHAT_ID, { includeDeleted: true })).toBe(200);
    });

    it("goes on below the stored messages of a second that a capped run split, so a rerun with the same limit progresses", async () => {
        const sameSecond = [3, 2, 1].map(
            (id) =>
                new Api.Message({
                    id,
                    peerId: new Api.PeerUser({ userId: bigInt(CHAT_ID) }),
                    date: NEWEST_DATE,
                    message: `invented message ${id}`,
                })
        );
        const since = new Date((NEWEST_DATE - 86_400) * 1000);
        const until = new Date((NEWEST_DATE + 60) * 1000);

        await new ConversationSyncService(new ScriptedClient(sameSecond), store).syncRange(CHAT_ID, since, until, {
            limit: 2,
        });
        const rerun = await new ConversationSyncService(new ScriptedClient(sameSecond), store).syncRange(
            CHAT_ID,
            since,
            until,
            { limit: 2 }
        );

        expect(rerun.synced).toBe(1);
        expect(store.countMessages(CHAT_ID, { includeDeleted: true })).toBe(3);
    });

    it("keeps the cursor of a capped batch that lies wholly in the second below the range top", async () => {
        const sameSecond = [3, 2, 1].map(
            (id) =>
                new Api.Message({
                    id,
                    peerId: new Api.PeerUser({ userId: bigInt(CHAT_ID) }),
                    date: NEWEST_DATE,
                    message: `invented message ${id}`,
                })
        );
        const since = new Date((NEWEST_DATE - 86_400) * 1000);
        // The range top is one second above the messages, so the first batch covers no whole second.
        const until = new Date((NEWEST_DATE + 1) * 1000);

        await new ConversationSyncService(new ScriptedClient(sameSecond), store).syncRange(CHAT_ID, since, until, {
            limit: 2,
        });
        const rerun = await new ConversationSyncService(new ScriptedClient(sameSecond), store).syncRange(
            CHAT_ID,
            since,
            until,
            { limit: 2 }
        );

        expect(rerun.synced).toBe(1);
        expect(store.countMessages(CHAT_ID, { includeDeleted: true })).toBe(3);
    });

    it("spends one limit across every gap of the range", async () => {
        store.insertSyncSegment(CHAT_ID, {
            fromDateUnix: NEWEST_DATE - 100 * 60,
            toDateUnix: NEWEST_DATE - 50 * 60,
            fromMsgId: 200,
            toMsgId: 250,
        });

        const result = await new ConversationSyncService(new ScriptedClient(inventMessages(300)), store).syncRange(
            CHAT_ID,
            new Date((NEWEST_DATE - 86_400) * 1000),
            new Date((NEWEST_DATE + 60) * 1000),
            { limit: 30 }
        );

        expect(result.synced).toBe(30);
        expect(store.countMessages(CHAT_ID, { includeDeleted: true })).toBe(30);
    });

    it("spends a limit on the newest gap first", async () => {
        store.insertSyncSegment(CHAT_ID, {
            fromDateUnix: NEWEST_DATE - 100 * 60,
            toDateUnix: NEWEST_DATE - 50 * 60,
            fromMsgId: 200,
            toMsgId: 250,
        });

        await new ConversationSyncService(new ScriptedClient(inventMessages(300)), store).syncRange(
            CHAT_ID,
            new Date((NEWEST_DATE - 86_400) * 1000),
            new Date((NEWEST_DATE + 60) * 1000),
            { limit: 1 }
        );

        expect(store.queryMessages(CHAT_ID, { limit: 5, includeDeleted: true }).map((row) => row.id)).toEqual([300]);
    });

    it("records a batch's checkpoint before onBatch reports it", async () => {
        const segmentsAtReport: number[] = [];
        const service = new ConversationSyncService(new ScriptedClient(inventMessages(10)), store);

        await service.syncRange(CHAT_ID, new Date((NEWEST_DATE - 86_400) * 1000), new Date((NEWEST_DATE + 60) * 1000), {
            limit: 5,
            onBatch: () => segmentsAtReport.push(store.getSyncSegments(CHAT_ID).length),
        });

        expect(segmentsAtReport).toEqual([1]);
    });

    it("refuses a limit that is not a whole number above 0 before it fetches or records anything", async () => {
        const client = new ScriptedClient(inventMessages(5));
        const service = new ConversationSyncService(client, store);

        await expect(
            service.syncRange(CHAT_ID, new Date(0), new Date((NEWEST_DATE + 60) * 1000), { limit: Number.NaN })
        ).rejects.toThrow("whole number above 0");
        expect([client.offsetDates.length, store.getSyncSegments(CHAT_ID).length]).toEqual([0, 0]);
    });
});
