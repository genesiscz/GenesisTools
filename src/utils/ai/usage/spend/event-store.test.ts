import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { Storage } from "@genesiscz/utils/storage/storage";
import { claudeDriver } from "./drivers/claude";
import { grokDriver } from "./drivers/grok";
import { SpendEventStore, type StoredTranscript, TranscriptTakenError } from "./event-store";
import { readTail } from "./monitor";
import { DEFAULT_PRICING } from "./pricing";
import { readIntoStore } from "./resume";

const T = Date.parse("2026-03-10T12:00:00.000Z");
const WINDOW = [{ from: T - 1000, to: T + 3_600_000 }];

/** 1M input tokens of claude-3-5-haiku are $0.80. */
function turn(id: string, extra: Record<string, unknown> = {}): string {
    return `${SafeJSON.stringify({
        type: "assistant",
        timestamp: new Date(T).toISOString(),
        sessionId: "s1",
        message: { id, model: "claude-3-5-haiku", usage: { input_tokens: 1_000_000 } },
        ...extra,
    })}\n`;
}

describe("the spend event store", () => {
    let folder: string;
    let store: SpendEventStore;

    beforeEach(() => {
        folder = mkdtempSync(join(tmpdir(), "gt-event-store-"));
        store = SpendEventStore.open(new Storage("ai-spend"));
        store.setPrices(DEFAULT_PRICING);
    });

    afterEach(() => {
        store.close();
        rmSync(folder, { recursive: true, force: true });
    });

    const pathOf = (name: string) => join(folder, `${name}.jsonl`);
    const read = (
        name: string,
        options: { windowBytes?: number; tailReader?: typeof readTail } = {}
    ): StoredTranscript =>
        readIntoStore({
            store,
            driver: claudeDriver,
            file: pathOf(name),
            stat: statSync(pathOf(name)),
            known: store.transcript(pathOf(name)),
            tailReader: options.tailReader ?? readTail,
            windowBytes: options.windowBytes,
        }).transcript;
    const tokens = (...of: StoredTranscript[]) =>
        [...store.sums(new Set(of.map(({ file }) => file)), WINDOW).entries()].map(([file, [sum]]) => [
            file,
            sum.tokens,
        ]);

    test("a turn that a forked session copied counts once, in the transcript that was seen first", () => {
        writeFileSync(pathOf("parent"), turn("a") + turn("b"));
        writeFileSync(pathOf("fork"), turn("a") + turn("b") + turn("c"));
        const parent = read("parent");
        const fork = read("fork");
        expect(tokens(parent, fork)).toEqual([
            [fork.file, 1_000_000],
            [parent.file, 2_000_000],
        ]);
        // Only what is in scope competes: without the parent, the copies count for the fork.
        expect(tokens(fork)).toEqual([[fork.file, 3_000_000]]);
    });

    test("the turn itself wins over its sidechain copy, in the same transcript and in another one", () => {
        writeFileSync(pathOf("agent"), turn("x", { isSidechain: true }) + turn("y", { isSidechain: true }));
        writeFileSync(pathOf("lead"), turn("x") + turn("z", { isSidechain: true }) + turn("z"));
        const agent = read("agent");
        const lead = read("lead");
        expect(tokens(agent, lead)).toEqual([
            [agent.file, 1_000_000],
            [lead.file, 2_000_000],
        ]);
        expect(store.events(lead.file, 0).map((event) => event.sidechain)).toEqual([false, false]);
    });

    test("a read that is cut goes on from the last window it stored", () => {
        const all = Array.from({ length: 40 }, (_, i) => turn(`t${i}`)).join("");
        writeFileSync(pathOf("long"), all);
        let windows = 0;
        const offsets: number[] = [];
        const cut: typeof readTail = (path, offset, size) => {
            offsets.push(offset);
            if (++windows === 4) {
                throw new Error("killed");
            }

            return readTail(path, offset, size);
        };
        expect(() => read("long", { windowBytes: 1000, tailReader: cut })).toThrow("killed");
        const kept = store.transcript(pathOf("long"));
        expect(kept?.offset).toBe(offsets[3]);

        offsets.length = 0;
        windows = 10;
        const done = read("long", { windowBytes: 1000, tailReader: cut });
        expect(offsets[0]).toBe(kept?.offset ?? -1);
        expect(tokens(done)).toEqual([[done.file, 40_000_000]]);

        // The same for a file that has grown since a read to its end.
        appendFileSync(pathOf("long"), all.replaceAll('"t', '"later-t'));
        windows = 2;
        expect(() => read("long", { windowBytes: 1000, tailReader: cut })).toThrow("killed");
        const grown = store.transcript(pathOf("long"))?.offset ?? 0;
        expect(grown).toBeGreaterThan(done.offset);
        offsets.length = 0;
        read("long", { windowBytes: 1000, tailReader: cut });
        expect(offsets[0]).toBe(grown);
    });

    test("a reader whose transcript another one began again stops, and the events of the other one stay", () => {
        writeFileSync(pathOf("both"), turn("a"));
        const slow = store.begin(pathOf("both"), "claude");
        const winner = read("both");
        expect(() => store.append(slow, [], { readTo: 1, state: undefined })).toThrow(TranscriptTakenError);
        store.finish({ ...slow, size: 1, offset: 1 });
        expect(store.transcript(pathOf("both"))).toEqual(winner);
        expect(tokens(winner)).toEqual([[winner.file, 1_000_000]]);
    });

    test("a file with other bytes of the same length is read again, and an appended line is all that is read", () => {
        writeFileSync(pathOf("s"), turn("a"));
        const before = read("s");
        appendFileSync(pathOf("s"), turn("b"));
        const opened: number[] = [];
        const spied: typeof readTail = (path, offset, size) => {
            opened.push(offset);
            return readTail(path, offset, size);
        };
        expect(tokens(read("s", { tailReader: spied }))).toEqual([[before.file, 2_000_000]]);
        expect(opened).toEqual([Buffer.byteLength(turn("a"))]);

        writeFileSync(pathOf("s"), (turn("a") + turn("b")).replaceAll("1000000", "3000000"));
        expect(tokens(read("s"))).toEqual([[before.file, 6_000_000]]);
    });

    const costs = (file: number) => store.events(file, 0).map((event) => event.cost);

    test("an append after another process priced the store with its table keeps one table for all costs", () => {
        const dear = {
            ...DEFAULT_PRICING,
            "claude-3-5-haiku": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
        };
        writeFileSync(pathOf("s"), turn("a"));
        const first = read("s");
        store.commit();

        const other = SpendEventStore.open(new Storage("ai-spend"));
        other.setPrices(dear);
        other.close();

        appendFileSync(pathOf("s"), turn("b"));
        read("s");
        store.commit();
        const mine = costs(first.file);
        expect(mine[0]).toBe(mine[1]);

        const later = SpendEventStore.open(new Storage("ai-spend"));
        later.setPrices(dear);
        later.close();
        expect(costs(first.file)).toEqual([2, 2]);
    });

    test("a copy that another process adds while the totals are read is not counted twice", () => {
        writeFileSync(pathOf("parent"), turn("read-while-added"));
        writeFileSync(pathOf("fork"), "");
        const parent = read("parent");
        const fork = read("fork");
        store.commit();

        const other = SpendEventStore.open(new Storage("ai-spend"));
        other.setPrices(DEFAULT_PRICING);
        const original = Database.prototype.query;
        let added = false;
        const query = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
            if (!added && sql.includes("copied = 1 AND")) {
                added = true;
                writeFileSync(pathOf("fork"), turn("read-while-added"));
                readIntoStore({
                    store: other,
                    driver: claudeDriver,
                    file: pathOf("fork"),
                    stat: statSync(pathOf("fork")),
                    known: other.transcript(pathOf("fork")),
                    tailReader: readTail,
                });
                other.commit();
            }

            return original.call(this, sql);
        } as typeof original);
        try {
            expect(tokens(parent, fork)).toEqual([[parent.file, 1_000_000]]);
            expect(added).toBe(true);
        } finally {
            query.mockRestore();
            other.close();
        }
    });

    test("a grown file whose read part was written anew is read from its start", () => {
        writeFileSync(pathOf("s"), turn("a"));
        const before = read("s");
        writeFileSync(pathOf("s"), turn("b").replaceAll("1000000", "3000000") + turn("c"));
        appendFileSync(pathOf("s"), turn("d"));
        expect(tokens(read("s"))).toEqual([[before.file, 5_000_000]]);
    });

    test("a rewrite while a transcript is read is seen by the next run", () => {
        writeFileSync(pathOf("s"), turn("a"));
        const rewriting: typeof readTail = (path, offset, size) => {
            const text = readTail(path, offset, size);
            writeFileSync(path, turn("a").replaceAll("1000000", "3000000"));
            utimesSync(path, 1_700_000_000, 1_700_000_000);
            return text;
        };
        const first = read("s", { tailReader: rewriting });
        expect(tokens(first)).toEqual([[first.file, 1_000_000]]);
        expect(tokens(read("s"))).toEqual([[first.file, 3_000_000]]);
    });

    test("a sidechain turn that a later record names the model of stays a sidechain turn", () => {
        const nameless = turn("a", { isSidechain: true }).replace('"model":"claude-3-5-haiku",', "");
        writeFileSync(pathOf("agent"), nameless + turn("a", { isSidechain: true }));
        const agent = read("agent");
        expect(store.events(agent.file, 0).map((event) => [event.model, event.sidechain])).toEqual([
            ["claude-3-5-haiku", true],
        ]);
    });

    test("a transcript whose read was cut and that was written anew is read from its start", () => {
        const lines = (name: string) => Array.from({ length: 20 }, (_, i) => turn(`${name}${i}`)).join("");
        writeFileSync(pathOf("s"), lines("old"));
        let windows = 0;
        const cut: typeof readTail = (path, offset, size) => {
            if (++windows === 3) {
                throw new Error("killed");
            }

            return readTail(path, offset, size);
        };
        expect(() => read("s", { windowBytes: 1000, tailReader: cut })).toThrow("killed");

        writeFileSync(pathOf("s"), lines("new").replaceAll("1000000", "3000000"));
        const done = read("s");
        expect(tokens(done)).toEqual([[done.file, 60_000_000]]);
    });

    const grokTurn = (eventId: string, model?: string) =>
        `${SafeJSON.stringify({
            timestamp: T / 1000,
            params: {
                sessionId: "g1",
                update: {
                    sessionUpdate: "turn_completed",
                    usage: {
                        inputTokens: 10,
                        outputTokens: 1,
                        ...(model ? { modelUsage: { [model]: { inputTokens: 10, outputTokens: 1 } } } : {}),
                    },
                },
                _meta: { eventId, agentTimestampMs: T },
            },
        })}\n`;
    const readHeld = (options: { windowBytes?: number; tailReader?: typeof readTail } = {}) => {
        const file = join(folder, "updates.jsonl");
        return readIntoStore({
            store,
            driver: grokDriver,
            file,
            stat: statSync(file),
            known: store.transcript(file),
            tailReader: options.tailReader ?? readTail,
            windowBytes: options.windowBytes,
        }).transcript;
    };
    const models = (file: number) =>
        store
            .events(file, 0)
            .map((event) => event.model)
            .sort();

    test("a turn that stood after a held one and was written out of the file leaves the store", () => {
        const file = join(folder, "updates.jsonl");
        const kept = grokTurn("e0", "grok-a") + grokTurn("e1");
        writeFileSync(file, kept + grokTurn("e2", "grok-c"));
        expect(models(readHeld().file)).toEqual(["grok-a", "grok-c", "unknown"]);

        writeFileSync(file, kept);
        expect(models(readHeld().file)).toEqual(["grok-a", "unknown"]);
    });

    test("a held read that is cut still sees that a later turn was written out of the file", () => {
        const file = join(folder, "updates.jsonl");
        const kept = grokTurn("e0", "grok-a") + grokTurn("e1");
        writeFileSync(file, kept + grokTurn("e2", "grok-c"));
        readHeld();
        appendFileSync(file, grokTurn("e3", "grok-d"));
        let windows = 0;
        const cut: typeof readTail = (path, offset, size) => {
            if (++windows === 2) {
                throw new Error("killed");
            }

            return readTail(path, offset, size);
        };
        const oneLine = Buffer.byteLength(grokTurn("e1")) + 1;
        expect(() => readHeld({ windowBytes: oneLine, tailReader: cut })).toThrow("killed");

        writeFileSync(file, kept + grokTurn("e9", "grok-a"));
        expect(models(readHeld().file)).toEqual(["grok-a", "grok-a", "unknown"]);
    });

    test("a Grok turn without a model is read again until the summary names it, and counts once", () => {
        const file = join(folder, "updates.jsonl");
        const turnCompleted = (eventId: string) =>
            `${SafeJSON.stringify({
                timestamp: T / 1000,
                params: {
                    sessionId: "g1",
                    update: { sessionUpdate: "turn_completed", usage: { inputTokens: 10, outputTokens: 1 } },
                    _meta: { eventId, agentTimestampMs: T },
                },
            })}\n`;
        const readGrok = () =>
            readIntoStore({
                store,
                driver: grokDriver,
                file,
                stat: statSync(file),
                known: store.transcript(file),
                tailReader: readTail,
            }).transcript;
        const seen = (number: number) => store.events(number, 0).map((event) => [event.model, event.tokens]);

        writeFileSync(join(folder, "summary.json"), SafeJSON.stringify({ current_model_id: " " }));
        writeFileSync(file, turnCompleted("e1"));
        expect(seen(readGrok().file)).toEqual([["unknown", 11]]);
        appendFileSync(file, turnCompleted("e2"));
        expect(seen(readGrok().file)).toEqual([
            ["unknown", 11],
            ["unknown", 11],
        ]);

        writeFileSync(join(folder, "summary.json"), SafeJSON.stringify({ current_model_id: "grok-b" }));
        const named = readGrok();
        expect(seen(named.file)).toEqual([
            ["grok-b", 11],
            ["grok-b", 11],
        ]);
        expect(named.offset).toBe(statSync(file).size);
    });
});
