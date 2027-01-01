import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ConversationSyncService } from "@app/telegram/lib/ConversationSyncService";
import { TelegramHistoryStore } from "@app/telegram/lib/TelegramHistoryStore";
import { TGClient } from "@app/telegram/lib/TGClient";
import { makeTempDir } from "@genesiscz/utils/paths";
import type { JudgeLine, JudgeLines } from "@genesiscz/utils/work/integrations/judge";
import { aiSchema, type IntegrationConfig } from "@genesiscz/utils/work/integrations/shapes";
import type { PageInput, RunTally } from "@genesiscz/utils/work/integrations/types";
import bigInt from "big-integer";
import { Api } from "telegram";
import { type TelegramDeps, telegramIntegration } from "./index";
import { openTelegram, syncChats } from "./reader";

const NOW = new Date("2026-12-31T12:00:00.000Z");
const EVA = "1001";
const PETR = "1002";
const TWIN = "1003";
const CLUB = "-100777";
const day = (n: number, minute = 0) => Date.UTC(2026, 11, n, 9, minute) / 1000;

let path: string;
let asked: JudgeLine[][];
let syncs: string[][];
let syncedFrom: Date[];
let history: TelegramHistoryStore;
let nextId = 0;

function say(chatId: string, text: string, time: number, { mine = false, sender = chatId } = {}): number {
    const id = ++nextId;
    history.upsertMessageWithRevision(chatId, {
        id,
        senderId: sender,
        text,
        mediaDescription: undefined,
        isOutgoing: mine,
        date: new Date(time * 1000).toISOString(),
        dateUnix: time,
    });
    return id;
}

const peer = (id: string, name: string) => ({
    peer_key: id,
    peer_id: id,
    peer_type: "user" as const,
    kind: "user" as const,
    display_name: name,
    username: null,
    access_hash: null,
});

const judge: JudgeLines = async (lines) => {
    asked.push([...lines]);
    return {
        ok: true,
        verdicts: lines.map(({ text }) => ({
            mine: text.includes("please"),
            title: "Do the thing",
            due: null,
            urgent: false,
            reply: false,
            waits: false,
        })),
    };
};

const config = (scopes: string[]): IntegrationConfig => {
    const from = "2026-12-17";
    const places = Object.fromEntries(scopes.map((scope) => [scope, { project: "Shop", from }]));
    const ai = aiSchema.parse({});
    return { enabled: true, project: "Home", from, scopes: places, settings: {}, ai, approvals: {} };
};

const deps = (): TelegramDeps => ({
    signedIn: async () => true,
    open: async () => openTelegram({ now: NOW, path, me: { firstName: "Jan", username: "jan_invented" } }),
    sync: async (ids, from) => {
        syncedFrom.push(from);
        syncs.push([...ids]);
        return "synced";
    },
});

async function read(
    setup: IntegrationConfig,
    {
        with: own = {} as Partial<TelegramDeps>,
        cursor = null as unknown,
        model = judge as JudgeLines | "not-asked" | null,
        bound = new Map<string, string>(),
        bind = (() => {}) as PageInput["bind"],
    } = {}
) {
    const tally: RunTally = { read: 0, counts: {}, unnamed: new Set(), seen: new Set() };
    const { reads } = telegramIntegration({ ...deps(), ...own });
    const got = await reads?.page(
        {
            config: setup,
            cursor,
            since: null,
            limit: 25,
            looking: false,
            signal: AbortSignal.timeout(5000),
            tally,
            outcomes: new Map(),
            bound,
            bind,
            ...(model ? { judge: model } : {}),
        },
        () => true
    );
    return { got, tally };
}

async function page(...args: Parameters<typeof read>) {
    const { got, tally } = await read(...args);

    if (got?.kind !== "page") {
        throw new Error(`blocked: ${got?.reason}`);
    }

    return { ...got, tally };
}

beforeEach(() => {
    path = join(makeTempDir("telegram-source"), "history.db");
    asked = [];
    syncs = [];
    syncedFrom = [];
    nextId = 0;
    history = new TelegramHistoryStore();
    history.open(path);
    history.upsertPeers([peer(EVA, "Eva Invented"), peer(PETR, "Petr"), peer(TWIN, "Petr")]);
    history.upsertChat({ chat_id: EVA, chat_type: "user", title: "Eva Invented", username: null });
    history.upsertChat({ chat_id: PETR, chat_type: "user", title: "Petr", username: null });
    history.upsertChat({ chat_id: TWIN, chat_type: "user", title: "Petr", username: null });
    history.upsertChat({ chat_id: CLUB, chat_type: "group", title: "Invented club", username: null });
    say(EVA, "bring the keys, please", day(18, 1));
    say(EVA, "yes, please remind me", day(18, 2), { mine: true });
    history.markMessageDeleted(EVA, say(EVA, "deleted, please", day(18, 3)));
    say(PETR, "secret words, please", day(18, 4));
    say(TWIN, "more secret words", day(18, 5));
    say(CLUB, "@jan_invented book the room, please", day(18, 6), { sender: EVA });
});

describe("a named chat", () => {
    test("is synced and read alone, and no word of it stands in an item", async () => {
        const { entries, tally } = await page(config(["Eva Invented", "Invented club"]));

        expect(syncs).toEqual([[CLUB, EVA]]);
        // From the first day of the scopes, as the read itself.
        expect(syncedFrom).toEqual([new Date(2026, 11, 17)]);
        expect(asked.flat().map(({ text }) => text)).toEqual([
            "Eva Invented to the owner Jan: bring the keys, please",
            "the owner Jan to Eva Invented: yes, please remind me",
            "Eva Invented to a group with the owner Jan (it mentions the owner): @jan_invented book the room, please",
        ]);
        expect(entries.map(({ origin }) => [origin.quote, origin.link])).toEqual([
            [null, null],
            [null, null],
            [null, null],
        ]);
        expect([...tally.unnamed].filter((name) => name.startsWith("Petr ("))).toHaveLength(2);
    });

    test("a named chat that has been silent here for months is still synced", async () => {
        const quiet = "1004";
        history.upsertChat({ chat_id: quiet, chat_type: "user", title: "Ota Invented", username: null });
        say(quiet, "see you", Date.UTC(2026, 5, 1) / 1000);
        const { tally } = await page(config(["Ota Invented"]));

        expect(syncs).toEqual([[quiet]]);
        expect([...tally.unnamed]).not.toContain("Ota Invented");

        // Renamed since: the id keeps it in the list.
        history.upsertChat({ chat_id: quiet, chat_type: "user", title: "Ota Renamed", username: null });
        await page(config(["Ota Invented"]), { bound: new Map([["Ota Invented", quiet]]) });
        expect(syncs).toEqual([[quiet], [quiet]]);
    });

    test("a chat keeps the name it had, when another one takes the same name", async () => {
        history.upsertChat({ chat_id: TWIN, chat_type: "user", title: "Eva Invented", username: null });
        const { entries, tally } = await page(config(["Eva Invented"]), { bound: new Map([["Eva Invented", EVA]]) });

        expect(syncs).toEqual([[EVA]]);
        expect(entries).toHaveLength(2);
        expect([...tally.unnamed].filter((name) => name.startsWith("Eva Invented ("))).toHaveLength(1);
    });

    test("the id of a name is kept before its chat is downloaded, and nothing is downloaded without it", async () => {
        const order: unknown[] = [];
        const sync: TelegramDeps["sync"] = async (ids) => {
            order.push(ids);
            return "synced";
        };
        await page(config(["Eva Invented"]), { with: { sync }, bind: (learnt) => order.push([...learnt]) });
        expect(order.slice(0, 2)).toEqual([[["Eva Invented", EVA]], [EVA]]);

        const refused = read(config(["Eva Invented"]), {
            bind: () => {
                throw new Error("not kept");
            },
        });
        await expect(refused).rejects.toThrow("not kept");
        expect(syncs).toEqual([]);
    });

    test("two chats with one name need the name with its end", async () => {
        await page(config(["Petr"]));

        expect(asked).toEqual([]);
        expect(syncs).toEqual([]);
    });

    test("a look and a run with no model never go to Telegram", async () => {
        const look = await page(config(["Eva Invented"]), { model: "not-asked" });
        const none = await page(config(["Eva Invented"]), { model: null });

        expect(syncs).toEqual([]);
        expect(look.tally.counts["no-judge"]).toBe(2);
        expect(none.tally.counts["no-reader"]).toBe(2);
        expect(none.cursor).toBeNull();
    });

    test("a message that the sync brought is read in the same run, and then only what is new", async () => {
        const setup = config(["Eva Invented"]);
        const sync: TelegramDeps["sync"] = async () => {
            say(EVA, "and the map, please", day(19));
            return "synced";
        };
        const first = await page(setup, { with: { sync } });

        expect(first.entries).toHaveLength(3);
        const second = await page(setup, { cursor: first.cursor });

        expect(second.entries).toEqual([]);
        expect(asked).toHaveLength(1);
    });

    test("a history that numbers its rows anew is read from the first day again", async () => {
        const setup = config(["Eva Invented"]);
        const first = await page(setup);
        const again = await page(setup, { cursor: { row: 2, mark: "1001/999" } });

        expect(first.entries).toHaveLength(2);
        expect(again.entries).toHaveLength(2);
    });
});

/** Yields invented messages as Telegram does: the newest first, below `offsetDate` and `maxId`. */
class ScriptedClient extends TGClient {
    yielded = 0;

    constructor(private readonly messages: Api.Message[]) {
        super(1, "0".repeat(32));
    }

    override async *getMessages(
        _chat: string,
        { offsetDate, maxId, limit }: { offsetDate?: number; maxId?: number; limit?: number } = {}
    ): AsyncGenerator<Api.Message> {
        const found = this.messages
            .filter((one) => (!offsetDate || one.date < offsetDate) && (!maxId || one.id < maxId))
            .slice(0, limit);

        for (const message of found) {
            this.yielded++;
            yield message;
        }
    }
}

test("a sync downloads so many messages in one run, and the next ones go on where it stopped", async () => {
    const chat = "1005";
    const message = (id: number, date: number) =>
        new Api.Message({ id, peerId: new Api.PeerUser({ userId: bigInt(chat) }), date, message: `invented ${id}` });
    // The first one is from before the first day.
    const dates = [day(10), day(18, 1), day(18, 2), day(18, 3), day(18, 4), day(18, 5)];
    const client = new ScriptedClient(dates.map((date, n) => message(n + 1, date)).reverse());
    const service = new ConversationSyncService(client, history);
    const run = async () => {
        client.yielded = 0;
        await syncChats({
            service,
            store: history,
            chatIds: [chat],
            from: new Date(day(17) * 1000),
            until: NOW,
            limit: 2,
        });
        return history.queryMessages(chat, {}).map(({ id }) => id);
    };

    expect(await run()).toHaveLength(2);
    expect(client.yielded).toBe(2);
    expect(await run()).toHaveLength(4);
    expect((await run()).toSorted()).toEqual([2, 3, 4, 5, 6]);
});

test("no session and no history are said, each with the command that repairs it", async () => {
    const setup = config(["Eva Invented"]);
    const out = await read(setup, { with: { signedIn: async () => false } });
    const expired = await read(setup, { with: { sync: async () => "signed-out" } });
    const empty = await read(setup, { with: { open: async () => openTelegram({ path: `${path}.none` }) } });

    for (const { got } of [out, expired]) {
        expect(got?.kind === "blocked" ? got.fix?.command : got).toContain("telegram login");
    }

    expect(empty.got).toMatchObject({ kind: "blocked", code: "nothing-to-read" });
});

test("a Telegram that does not answer stops the read, so nothing is passed over", async () => {
    const { got } = await read(config(["Eva Invented"]), {
        with: {
            sync: async () => {
                throw new Error("invented outage");
            },
        },
    });

    expect(got).toMatchObject({ kind: "blocked", code: "no-answer" });
    expect(asked).toEqual([]);
});
