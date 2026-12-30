import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { Storage } from "@genesiscz/utils/storage/storage";
import { claudeDriver } from "./drivers/claude";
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
});
