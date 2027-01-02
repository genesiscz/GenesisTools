import { describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveHistoryProvider } from "@genesiscz/utils/agent-sessions/provider";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { isObject } from "@genesiscz/utils/object";
import { transcriptAround } from "./around";
import * as load from "./load";
import { allTranscriptTurns, FULL_PARSE_MAX_BYTES, transcriptEnvelope } from "./load";
import type { ResolvedTranscript } from "./resolve";
import { searchTranscript } from "./search";
import { indexedClaudeEnvelope, indexedTurnPages, indexedTurnsWithin, turnIndexFor } from "./turn-index";
import { totalsOf } from "./types";

let serial = 0;
const USER_LINE = '{"type":"user","uuid":"u';

/** The same file with one prompt line turned into a non-turn line of the same length. */
function breakPrompt(text: string, at: number): string {
    return `${text.slice(0, at)}{"type":"xser"${text.slice(at + '{"type":"user"'.length)}`;
}

/** Whole seconds, so a pinned mtime reads back exactly; a coarse clock could give two quick writes one mtime. */
const PINNED_MTIME = 1_700_000_000;

/** Rewrites `file` in place with the prompt of round `round` broken, and sets its mtime to `mtime` seconds. */
function rewriteRound(file: string, round: number, mtime: number): void {
    const text = readFileSync(file, "utf8");
    writeFileSync(file, breakPrompt(text, text.lastIndexOf(USER_LINE, text.indexOf(`prompt ${round} `))));
    utimesSync(file, mtime, mtime);
}
const at = () => new Date(1_700_000_000_000 + serial * 1000).toISOString();
const line = (value: unknown) => `${SafeJSON.stringify(value, { strict: true })}\n`;

function user(text: string): string {
    serial += 1;
    return line({ type: "user", uuid: `u${serial}`, timestamp: at(), message: { role: "user", content: text } });
}

function assistant(text: string, toolId?: string): string {
    serial += 1;
    const content: unknown[] = [{ type: "text", text }];
    if (toolId) {
        content.push({ type: "tool_use", id: toolId, name: "Bash", input: { command: `echo ${toolId}` } });
    }
    return line({ type: "assistant", uuid: `a${serial}`, timestamp: at(), message: { role: "assistant", content } });
}

function toolResult(toolId: string, output: string): string {
    serial += 1;
    return line({
        type: "user",
        uuid: `r${serial}`,
        timestamp: at(),
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: output }] },
    });
}

function meta(text: string): string {
    serial += 1;
    return line({
        type: "user",
        uuid: `m${serial}`,
        isMeta: true,
        timestamp: at(),
        message: { role: "user", content: text },
    });
}

/** A conversation of `rounds` exchanges: prompt, answer with a tool, its result, and a meta line. */
function conversation(rounds: number, prefix = ""): string {
    let text = "";
    for (let i = 0; i < rounds; i++) {
        const tool = `${prefix}t${i}`;
        text += user(`${prefix}prompt ${i} — žluťoučký kůň 🐴`);
        text += assistant(`${prefix}answer ${i}`, tool);
        text += toolResult(tool, `${prefix}out ${i} ✓`);
        text += meta(`${prefix}caveat ${i}`);
    }
    return text;
}

function setup(content: string): { resolved: ResolvedTranscript; dir: string; file: string } {
    const root = mkdtempSync(join(tmpdir(), "gt-turn-index-"));
    const file = join(root, "session.jsonl");
    writeFileSync(file, content);
    return {
        resolved: { provider: "claude", source: "native", sessionId: "session", filePath: file },
        dir: join(root, "index"),
        file,
    };
}

const slices = [{}, { limit: 3 }, { offset: 0, limit: 2 }, { offset: 5, limit: 4 }, { offset: 999, limit: 5 }];

async function expectSameAsFullParse(resolved: ResolvedTranscript, dir: string): Promise<void> {
    for (const slice of slices) {
        const indexed = indexedClaudeEnvelope(resolved, slice, { minBytes: 0, dir });
        const full = await transcriptEnvelope(resolved, slice);
        expect(indexed).not.toBeNull();
        expect(indexed).toEqual(full);
    }
}

describe("indexedClaudeEnvelope", () => {
    test("returns the same envelope as the full parse for every slice", async () => {
        const { resolved, dir } = setup(conversation(6));
        await expectSameAsFullParse(resolved, dir);
    });

    test("a page before the tail reads its turns and their result reach, not the rest of the file", async () => {
        // 80 turns: `{ offset: 0, limit: 2 }` and `{ offset: 5, limit: 4 }` stop well before the end.
        const { resolved, dir, file } = setup(conversation(40));
        utimesSync(file, PINNED_MTIME, PINNED_MTIME);
        await expectSameAsFullParse(resolved, dir);
        const first = indexedClaudeEnvelope(resolved, { offset: 0, limit: 2 }, { minBytes: 0, dir });

        // Break the prompt of turn 40 in place with the old mtime restored: same size, same inode,
        // same head and tail, so nothing tells the index, and only a read that reaches the line notices.
        rewriteRound(file, 20, PINNED_MTIME);

        expect(indexedClaudeEnvelope(resolved, { offset: 0, limit: 2 }, { minBytes: 0, dir })).toEqual(first);
        // Negative control: the tail page reads the broken line, and the turn count check refuses it.
        expect(indexedClaudeEnvelope(resolved, {}, { minBytes: 0, dir })).toBeNull();
    });

    test("a response split over several rows counts its usage once, as the full parse does", async () => {
        const row = (content: unknown[], output: number) => {
            serial += 1;
            return line({
                type: "assistant",
                uuid: `a${serial}`,
                timestamp: at(),
                message: {
                    id: "msg_split",
                    role: "assistant",
                    content,
                    usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: output },
                },
            });
        };
        const { resolved, dir, file } = setup(user("split it") + row([{ type: "text", text: "part one" }], 5));
        appendFileSync(
            file,
            row([{ type: "tool_use", id: "split-tool", name: "Bash", input: { command: "echo" } }], 9)
        );

        const indexed = indexedClaudeEnvelope(resolved, {}, { minBytes: 0, dir });
        expect(indexed?.totals).toEqual((await transcriptEnvelope(resolved, {})).totals);
        expect(indexed?.totals?.modelCalls).toBe(1);
    });

    test("extends the index for appended lines instead of rebuilding it", async () => {
        const { resolved, dir, file } = setup(conversation(4));
        const first = turnIndexFor(file, { minBytes: 0, dir });
        const offsets = [...(first?.turnOffsets ?? [])];

        appendFileSync(file, conversation(3, "late "));
        const grown = turnIndexFor(file, { minBytes: 0, dir });
        expect(grown?.turnOffsets.slice(0, offsets.length)).toEqual(offsets);
        expect(grown?.turnOffsets.length).toBe(offsets.length + 6);
        await expectSameAsFullParse(resolved, dir);
    });

    test("rebuilds when the file was rewritten under the same name", async () => {
        const { resolved, dir, file } = setup(conversation(5));
        turnIndexFor(file, { minBytes: 0, dir });
        writeFileSync(file, conversation(2, "other "));
        await expectSameAsFullParse(resolved, dir);
    });

    test("rebuilds after a rewrite in place that keeps the head and the size", async () => {
        const { resolved, dir, file } = setup(conversation(15));
        const turns = turnIndexFor(file, { minBytes: 0, dir })?.turnOffsets.length;

        // The last prompt stops being a turn: one turn fewer, same size, same first 4 KiB.
        const text = readFileSync(file, "utf8");
        writeFileSync(file, breakPrompt(text, text.lastIndexOf(USER_LINE)));

        expect(turnIndexFor(file, { minBytes: 0, dir })?.turnOffsets.length).toBe((turns ?? 0) - 1);
        await expectSameAsFullParse(resolved, dir);
    });

    test("rebuilds after a same-size rewrite between the head and the tail it checks", async () => {
        const { resolved, dir, file } = setup(conversation(40));
        utimesSync(file, PINNED_MTIME, PINNED_MTIME);
        const turns = turnIndexFor(file, { minBytes: 0, dir })?.turnOffsets.length;

        // Turn 40 of 80 sits far from both hashed windows: only the later mtime says the file was rewritten.
        rewriteRound(file, 20, PINNED_MTIME + 1);

        expect(turnIndexFor(file, { minBytes: 0, dir })?.turnOffsets.length).toBe((turns ?? 0) - 1);
        await expectSameAsFullParse(resolved, dir);
    });

    test("a file that only got a new time keeps its index", async () => {
        const { resolved, dir, file } = setup(conversation(40));
        utimesSync(file, PINNED_MTIME, PINNED_MTIME);
        const turns = turnIndexFor(file, { minBytes: 0, dir })?.turnOffsets.length;
        utimesSync(file, PINNED_MTIME + 3600, PINNED_MTIME + 3600);

        // A build may spend nothing here, so an index that starts over is not usable.
        const budget = { bytes: 0, ms: 0 };
        expect(turnIndexFor(file, { minBytes: 0, dir, budget })?.turnOffsets.length).toBe(turns);
        await expectSameAsFullParse(resolved, dir);
    });

    test("rebuilds after a rewrite inside a hashed window that keeps size, mtime and inode", async () => {
        // Round 0 is in the first 4 KiB, round 14 in the last 4 KiB before the indexed end.
        for (const round of [0, 14]) {
            const { resolved, dir, file } = setup(conversation(15));
            utimesSync(file, PINNED_MTIME, PINNED_MTIME);
            const turns = turnIndexFor(file, { minBytes: 0, dir })?.turnOffsets.length;

            // The old mtime restored: the stamp says nothing changed, only the hashes can tell.
            rewriteRound(file, round, PINNED_MTIME);

            expect({ round, turns: turnIndexFor(file, { minBytes: 0, dir })?.turnOffsets.length }).toEqual({
                round,
                turns: (turns ?? 0) - 1,
            });
            await expectSameAsFullParse(resolved, dir);
        }
    });

    test("skips a half-written last line until it is complete", async () => {
        const { resolved, dir, file } = setup(conversation(3));
        const whole = assistant("finished later", "tz");
        appendFileSync(file, whole.slice(0, 25));
        await expectSameAsFullParse(resolved, dir);
        const before = turnIndexFor(file, { minBytes: 0, dir })?.turnOffsets.length;

        writeFileSync(file, readFileSync(file, "utf8") + whole.slice(25));
        expect(turnIndexFor(file, { minBytes: 0, dir })?.turnOffsets.length).toBe((before ?? 0) + 1);
        await expectSameAsFullParse(resolved, dir);
    });

    test("leaves small files, other providers and worker files to the full parse", () => {
        const { resolved, dir } = setup(conversation(2));
        expect(indexedClaudeEnvelope(resolved, {}, { dir })).toBeNull();
        expect(indexedClaudeEnvelope({ ...resolved, provider: "codex" }, {}, { minBytes: 0, dir })).toBeNull();
        expect(indexedClaudeEnvelope({ ...resolved, source: "worker" }, {}, { minBytes: 0, dir })).toBeNull();
    });
});

describe("a build in pages", () => {
    const UNLIMITED = { ms: 60_000, bytes: Number.MAX_SAFE_INTEGER };

    test("a build stopped at its budget saves its pages, and the next call goes on from the last one", async () => {
        const { resolved, dir, file } = setup(conversation(30));
        const whole = turnIndexFor(file, { minBytes: 0, dir: `${dir}-whole`, budget: UNLIMITED });

        // One small page per call: each call reads one page, saves it and stops.
        const step = { minBytes: 0, dir, pageBytes: 512, budget: { ms: 60_000, bytes: 1 } };
        expect(turnIndexFor(file, step)).toBeNull();
        const saved = SafeJSON.parse(readFileSync(`${dir}/${readdirSync(dir)[0]}`, "utf8"), { strict: true }) as {
            building?: boolean;
            indexedBytes: number;
            turnOffsets: number[];
        };
        expect(saved.building).toBe(true);
        expect(saved.indexedBytes).toBeGreaterThan(0);
        expect(saved.indexedBytes).toBeLessThan(statSync(file).size);

        let calls = 1;
        let index = turnIndexFor(file, step);
        while (!index && calls < 1000) {
            calls += 1;
            index = turnIndexFor(file, step);
        }

        expect(calls).toBeGreaterThan(2);
        expect(index?.building).toBeUndefined();
        expect(index?.turnOffsets.slice(0, saved.turnOffsets.length)).toEqual(saved.turnOffsets);
        expect(index?.turnOffsets).toEqual(whole?.turnOffsets ?? []);
        expect(index?.totals).toEqual(whole?.totals ?? { modelCalls: 0 });
        await expectSameAsFullParse(resolved, dir);
    });

    test("a line longer than the budget is scanned across calls, so the build still moves on", async () => {
        const { resolved, dir, file } = setup(
            conversation(3) + user(`long prompt ${"x".repeat(20_000)}`) + conversation(3, "more ")
        );
        const whole = turnIndexFor(file, { minBytes: 0, dir: `${dir}-whole`, budget: UNLIMITED });

        // Each call reads 1 KiB in pages of 256 bytes: the scan of the long line goes on from where the last call stopped.
        const step = { minBytes: 0, dir, pageBytes: 256, budget: { ms: 60_000, bytes: 1024 } };
        let calls = 1;
        let index = turnIndexFor(file, step);
        while (!index && calls < 200) {
            calls += 1;
            index = turnIndexFor(file, step);
        }

        expect(calls).toBeGreaterThan(20_000 / 1024);
        expect(index?.lineScanned).toBeUndefined();
        expect(index?.turnOffsets).toEqual(whole?.turnOffsets ?? []);
        expect(index?.totals).toEqual(whole?.totals ?? { modelCalls: 0 });
        await expectSameAsFullParse(resolved, dir);
    });

    test("an append extends the index from its saved end, never from byte 0", async () => {
        const { resolved, dir, file } = setup(conversation(200));
        expect(turnIndexFor(file, { minBytes: 0, dir, budget: UNLIMITED })).not.toBeNull();
        const before = statSync(file).size;
        appendFileSync(file, conversation(2, "more "));
        const appended = statSync(file).size - before;

        // The budget covers the appended bytes and one page, far less than the file: only an extension finishes.
        const pageBytes = 4096;
        expect(before).toBeGreaterThan(appended + pageBytes * 4);
        const index = turnIndexFor(file, {
            minBytes: 0,
            dir,
            pageBytes,
            budget: { ms: 60_000, bytes: appended + pageBytes },
        });

        expect(index).not.toBeNull();
        await expectSameAsFullParse(resolved, dir);
    });

    test("pages of turns join into the whole parse, and a period reads only its turns with their index", async () => {
        const { resolved, dir, file } = setup(conversation(40));
        const options = { minBytes: 0, dir, budget: UNLIMITED };
        const full = await allTranscriptTurns(resolved);

        const pages = [...(indexedTurnPages(resolved, 7, options) ?? [])];
        expect(pages.length).toBe(Math.ceil(full.length / 7));
        expect(pages.flat()).toEqual(full);

        const times = full.map((turn) => Date.parse(turn.at ?? ""));
        const sinceMs = times[10] ?? 0;
        const untilMs = times[30] ?? 0;
        const expected = full
            .map((turn, index) => ({ turn, index }))
            .filter(({ turn }) => Date.parse(turn.at ?? "") >= sinceMs && Date.parse(turn.at ?? "") <= untilMs);
        expect(expected.length).toBeGreaterThan(0);
        expect(indexedTurnsWithin(resolved, { sinceMs, untilMs }, options)).toEqual(expected);
        expect(indexedTurnsWithin(resolved, { sinceMs: 0, untilMs: 1 }, options)).toEqual([]);
        expect(turnIndexFor(file, options)?.turnAts?.length).toBe(full.length);
    });

    test("a page that starts or ends inside a response counts its usage as the full parse does, for any page size", async () => {
        // One response is written as one row per content block, all sharing message.id. The full parse puts its usage
        // on its first visible row, with the last row's figures; a page cut through it must do the same.
        const row = (id: string, content: unknown[], output: number) => {
            serial += 1;
            return line({
                type: "assistant",
                uuid: `a${serial}`,
                timestamp: at(),
                message: {
                    id,
                    role: "assistant",
                    content,
                    usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: output },
                },
            });
        };
        let text = "";
        for (let i = 0; i < 6; i++) {
            const id = `msg_${i}`;
            text += user(`prompt ${i}`);
            // Round 3's response runs past the result reach, so its last figures sit far after its first row.
            const rows = i === 3 ? 20 : 3;
            for (let k = 0; k < rows; k++) {
                text += row(id, [{ type: "text", text: `part ${k} of ${i}` }], k + 1);
            }
            text += row(id, [{ type: "tool_use", id: `t${i}`, name: "Bash", input: { command: "echo" } }], 100 + i);
            text += toolResult(`t${i}`, `out ${i}`);
        }
        const { resolved, dir } = setup(text);
        const options = { minBytes: 0, dir, budget: UNLIMITED };
        const full = await allTranscriptTurns(resolved);

        for (const size of [1, 2, 3, 5, 7, 11]) {
            expect(totalsOf([...(indexedTurnPages(resolved, size, options) ?? [])].flat())).toEqual(totalsOf(full));
            expect([...(indexedTurnPages(resolved, size, options) ?? [])].flat()).toEqual(full);
        }

        const positions = full.map((_, index) => index);
        const sparse = indexedClaudeEnvelope(resolved, { turns: positions }, { ...options });
        expect(sparse?.turns).toEqual((await transcriptEnvelope(resolved, { turns: positions })).turns);
        const times = full.map((turn) => Date.parse(turn.at ?? ""));
        expect(indexedTurnsWithin(resolved, { sinceMs: times[6] ?? 0, untilMs: times[40] ?? 0 }, options)).toEqual(
            full.map((turn, index) => ({ turn, index })).filter(({ index }) => index >= 6 && index <= 40)
        );
    });

    test("an index written before turn times existed is built again with them", () => {
        const { dir, file } = setup(conversation(10));
        const built = turnIndexFor(file, { minBytes: 0, dir, budget: UNLIMITED });
        const indexFile = `${dir}/${readdirSync(dir)[0]}`;
        const old = SafeJSON.parse(readFileSync(indexFile, "utf8"), { strict: true }) as Record<string, unknown>;
        delete old.turnAts;
        writeFileSync(indexFile, SafeJSON.stringify(old, { strict: true }));

        const again = turnIndexFor(file, { minBytes: 0, dir, budget: UNLIMITED });
        expect(again?.turnAts?.length).toBe(built?.turnOffsets.length);
        expect(again?.turnOffsets).toEqual(built?.turnOffsets ?? []);
    });

    test("an index that disagrees with its lines is discarded, so a period read recovers", () => {
        const { resolved, dir, file } = setup(conversation(6));
        const options = { minBytes: 0, dir, budget: UNLIMITED };
        turnIndexFor(file, options);
        const indexFile = join(dir, readdirSync(dir)[0] ?? "");
        const saved: unknown = SafeJSON.parse(readFileSync(indexFile, "utf8"), { strict: true });
        if (!isObject(saved) || !Array.isArray(saved.turnOffsets)) {
            throw new Error("expected a saved turn index");
        }
        saved.turnOffsets[0] += 1;
        writeFileSync(indexFile, SafeJSON.stringify(saved, { strict: true }));
        const range = { sinceMs: 0, untilMs: Number.MAX_SAFE_INTEGER };

        expect(indexedTurnsWithin(resolved, range, options)).toBeNull();
        expect(indexedTurnsWithin(resolved, range, options)?.length).toBe(12);
    });

    test("a line longer than a page widens the page instead of stopping", async () => {
        const { resolved, dir, file } = setup(conversation(3) + user("x".repeat(5000)) + conversation(2, "after "));
        const index = turnIndexFor(file, { minBytes: 0, dir, pageBytes: 256, budget: UNLIMITED });

        expect(index).not.toBeNull();
        await expectSameAsFullParse(resolved, dir);
    });
});

describe("searchTranscript", () => {
    const content = () =>
        conversation(3) +
        user("the Timestamp of the deploy") +
        assistant("done", "tq") +
        toolResult("tq", "MARKER line");

    async function bothPaths(resolved: ResolvedTranscript, dir: string, query: string) {
        const indexed = await searchTranscript(resolved, { query }, { minBytes: 0, dir });
        const full = await searchTranscript(resolved, { query }, { minBytes: Number.POSITIVE_INFINITY, dir });
        expect(indexed).toEqual(full);
        return indexed;
    }

    test("matches text, tool input and tool result, case-insensitively, on the right turn", async () => {
        const { resolved, dir } = setup(content());
        // Turns: prompt 0, answer 0, prompt 1, answer 1, prompt 2, answer 2, the Timestamp prompt, done.
        expect((await bothPaths(resolved, dir, "ANSWER 1")).turns).toEqual([3]);
        expect((await bothPaths(resolved, dir, "echo t2")).turns).toEqual([5]);
        expect((await bothPaths(resolved, dir, "out 0 ✓")).turns).toEqual([1]);
        expect((await bothPaths(resolved, dir, "marker")).turns).toEqual([7]);
        expect((await bothPaths(resolved, dir, "ŽLUŤOUČKÝ")).turns).toEqual([0, 2, 4]);
    });

    test("ignores a hit on a JSON key but finds the same word in visible text", async () => {
        const { resolved, dir } = setup(content());
        expect(await bothPaths(resolved, dir, "tool_use_id")).toEqual({
            sessionId: "session",
            total: 0,
            turns: [],
            truncated: false,
        });
        expect((await bothPaths(resolved, dir, "timestamp")).turns).toEqual([6]);
    });

    test("a query with no ASCII run reads the turns through the finished index, not a whole parse", async () => {
        const { resolved, dir } = setup(content());
        const debug = spyOn(logger, "debug");
        try {
            expect((await bothPaths(resolved, dir, "ť")).turns).toEqual([0, 2, 4]);
            expect(debug.mock.calls.some((call) => call[1] === "transcript search via turn index pages")).toBe(true);
        } finally {
            debug.mockRestore();
        }
    });

    test("a session too large to parse whole says why it was not searched", async () => {
        const { resolved, dir } = setup(content());
        const size = spyOn(load, "transcriptByteSize").mockReturnValue(FULL_PARSE_MAX_BYTES);
        try {
            // One small page per call leaves the index unfinished.
            const building = { minBytes: 0, dir, pageBytes: 64, budget: { ms: 60_000, bytes: 1 } };
            expect((await searchTranscript(resolved, { query: "answer" }, building)).incomplete).toBe("index-building");
            expect((await searchTranscript(resolved, { query: "ť" }, building)).incomplete).toBe("index-building");

            const finished = { minBytes: 0, dir };
            expect(await searchTranscript(resolved, { query: "answer" }, finished)).not.toHaveProperty("incomplete");
            // The first turn's offset no longer points at its line.
            const indexFile = join(dir, readdirSync(dir)[0] ?? "");
            const saved: unknown = SafeJSON.parse(readFileSync(indexFile, "utf8"), { strict: true });
            if (!isObject(saved) || !Array.isArray(saved.turnOffsets)) {
                throw new Error("expected a saved turn index");
            }
            saved.turnOffsets[0] += 1;
            writeFileSync(indexFile, SafeJSON.stringify(saved, { strict: true }));
            expect((await searchTranscript(resolved, { query: "prompt" }, finished)).incomplete).toBe("index-mismatch");
            // The call that found the mismatch discarded the index, so the next one builds it again.
            expect(await searchTranscript(resolved, { query: "answer" }, finished)).not.toHaveProperty("incomplete");
            writeFileSync(indexFile, SafeJSON.stringify(saved, { strict: true }));
            expect((await searchTranscript(resolved, { query: "ť" }, finished)).incomplete).toBe("index-mismatch");
        } finally {
            size.mockRestore();
        }
    });

    test("caps the returned turns at limit and still counts every match", async () => {
        const { resolved, dir } = setup(content());
        const result = await searchTranscript(resolved, { query: "prompt", limit: 2 }, { minBytes: 0, dir });
        expect(result).toEqual({ sessionId: "session", total: 3, turns: [0, 2], truncated: true });
    });

    test("finds a tool result that lands after a later prompt", async () => {
        const late =
            user("start") + assistant("working", "tl") + user("are you done?") + toolResult("tl", "late RESULT");
        const { resolved, dir } = setup(late);
        expect((await bothPaths(resolved, dir, "late result")).turns).toEqual([1]);
        const sparse = indexedClaudeEnvelope(resolved, { turns: [1] }, { minBytes: 0, dir });
        const full = await transcriptEnvelope(resolved, { turns: [1] });
        expect(sparse).toEqual(full);
        expect(sparse?.turns[0]?.tools[0]?.result).toBe("late RESULT");
    });
});

describe("sparse envelopes", () => {
    test("returns exactly the requested turns with their global index, on both paths", async () => {
        const { resolved, dir } = setup(conversation(6));
        const turns = [9, 2, 2, 400, -1, 7];
        const indexed = indexedClaudeEnvelope(resolved, { turns }, { minBytes: 0, dir });
        const full = await transcriptEnvelope(resolved, { turns });
        expect(indexed).toEqual(full);
        expect(full.turns.map((turn) => turn.index)).toEqual([2, 7, 9]);
        expect(full.turns.map((turn) => turn.text)).toEqual(["prompt 1 — žluťoučký kůň 🐴", "answer 3", "answer 4"]);
        expect(full.nextOffset).toBe(10);
        expect(full.truncated).toBe(true);
    });

    test("a window from an offset carries the transcript's turn count on both paths", async () => {
        const { resolved, dir } = setup(conversation(6));
        const indexed = indexedClaudeEnvelope(resolved, { offset: 2, limit: 3 }, { minBytes: 0, dir });
        const full = await transcriptEnvelope(resolved, { offset: 2, limit: 3 });
        const everything = await transcriptEnvelope(resolved, { offset: 0, limit: 1000 });

        expect(indexed).toEqual(full);
        expect(full.nextOffset).toBe(5);
        expect(full.turnCount).toBe(everything.turns.length);
        expect(full.nextOffset).toBeLessThan(full.turnCount ?? 0);
        // truncated alone cannot say whether a window reaches the end: an offset above 0 sets it.
        expect(everything.truncated).toBe(false);
        expect(full.truncated).toBe(true);
    });

    test("a default slice carries no index", async () => {
        const { resolved, dir } = setup(conversation(2));
        const indexed = indexedClaudeEnvelope(resolved, {}, { minBytes: 0, dir });
        const full = await transcriptEnvelope(resolved, {});
        expect(full.turns.some((turn) => "index" in turn)).toBe(false);
        expect(indexed?.turns.some((turn) => "index" in turn)).toBe(false);
    });
});

describe("bounded receipt transcript context", () => {
    test("matches native Claude IDs with surrounding messages and attached tool results", () => {
        const fixture = setup(
            user("before") + assistant("at receipt", "native-tool") + toolResult("native-tool", "done") + user("after")
        );
        const result = transcriptAround({
            resolved: fixture.resolved,
            anchor: {
                kind: "native",
                provider: "claude",
                sessionId: "session",
                receivedAt: 1_700_000_000_000,
                toolCallId: "native-tool",
            },
        });
        expect(result.status).toBe("native");
        expect(result.before[0]?.text).toBe("before");
        expect(result.around[0]?.text).toBe("at receipt");
        expect(result.around[0]?.tools[0]?.result).toBe("done");
        expect(result.after[0]?.text).toBe("after");
    });

    test("a window cut inside a response gives each turn the usage the full parse gives it", async () => {
        // One response, three rows sharing message.id: the full parse counts its usage once, on the first row, with the
        // last row's figures. A window that starts at the second row or ends at the second row must not move it.
        const row = (content: unknown[], output: number) => {
            serial += 1;
            return line({
                type: "assistant",
                uuid: `a${serial}`,
                timestamp: at(),
                message: {
                    id: "msg_cut",
                    role: "assistant",
                    content,
                    usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: output },
                },
            });
        };
        const fixture = setup(
            user("before") +
                row([{ type: "text", text: "row one" }], 1) +
                row([{ type: "text", text: "row two" }], 2) +
                row([{ type: "tool_use", id: "cut-tool", name: "Bash", input: { command: "echo" } }], 3) +
                toolResult("cut-tool", "done") +
                user("after")
        );
        const full = new Map((await allTranscriptTurns(fixture.resolved)).map((turn) => [turn.id, turn.usage]));
        const usageOf = (turns: { text: string; usage?: unknown }[]) =>
            turns.map((turn) => [turn.text, turn.usage ?? null]);
        const expected = (turns: { id: string; text: string }[]) =>
            turns.map((turn) => [turn.text, full.get(turn.id.slice(turn.id.indexOf(":") + 1)) ?? null]);

        // Starts at row two: row one, before the window, holds the usage.
        const started = transcriptAround({
            resolved: fixture.resolved,
            anchor: { kind: "native", provider: "claude", sessionId: "session", receivedAt: 0, toolCallId: "cut-tool" },
            radius: 1,
            before: 1,
            after: 1,
        });
        expect(started.around[0]?.text).toBe("");
        expect(usageOf([...started.before, ...started.around])).toEqual(
            expected([...started.before, ...started.around])
        );

        // Ends at row two: row one holds the figures of row three, after the window.
        const rowOneAt = 1_700_000_000_000 + (serial - 4) * 1000;
        const ended = transcriptAround({
            resolved: fixture.resolved,
            anchor: { kind: "receipt-time", provider: "claude", sessionId: "session", receivedAt: rowOneAt },
            radius: 1,
            before: 0,
            after: 1,
        });
        expect(ended.around[0]?.text).toBe("row one");
        expect(usageOf([...ended.around, ...ended.after])).toEqual(expected([...ended.around, ...ended.after]));
        expect(ended.around[0]?.usage?.outputTokens).toBe(3);

        // A window whose first response reaches back past everything read: its first row is unknown, so no usage.
        const records = readFileSync(fixture.file, "utf8")
            .trim()
            .split("\n")
            .map((text) => SafeJSON.parse(text, { strict: true }))
            .filter(isObject);
        const reader = resolveHistoryProvider("claude").reader;
        const cut = reader.windowTurns(records.slice(2), {
            before: [],
            after: [],
            fromFileStart: false,
            toFileEnd: true,
        });
        expect(cut.map((turn) => turn.usage ?? null)).toEqual(cut.map(() => null));
        expect(
            reader.windowTurns(records.slice(1), {
                before: records.slice(0, 1),
                after: [],
                fromFileStart: true,
                toFileEnd: true,
            })[0]?.usage?.outputTokens
        ).toBe(3);
    });

    test("a row too long for the window still places its response's usage as the full parse does", async () => {
        // A line over 64 KB is never read whole, but a row of a response still decides where that response's usage
        // goes: on its first visible row, with its last row's figures. The reader keeps that much of the long row.
        const big = "y".repeat(70 * 1024);
        const row = (content: unknown[], output: number) => {
            serial += 1;
            return line({
                type: "assistant",
                uuid: `a${serial}`,
                timestamp: at(),
                message: {
                    id: "msg_long",
                    model: "claude-test",
                    role: "assistant",
                    content,
                    usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: output },
                },
            });
        };
        const longFirst = setup(
            user("before") +
                row([{ type: "text", text: `\n ${big}` }], 1) +
                row([{ type: "text", text: "row two" }], 2) +
                row([{ type: "tool_use", id: "long-tool", name: "Bash", input: { command: "echo" } }], 3) +
                toolResult("long-tool", "done")
        );
        const first = transcriptAround({
            resolved: longFirst.resolved,
            anchor: {
                kind: "native",
                provider: "claude",
                sessionId: "session",
                receivedAt: 0,
                toolCallId: "long-tool",
            },
            radius: 3,
            before: 2,
            after: 0,
        });
        expect(first.skippedLines).toBe(1);
        const firstTurns = [...first.before, ...first.around];
        expect(
            firstTurns.map((turn) => [turn.text.length > 100 ? "long" : turn.text, turn.usage?.outputTokens])
        ).toEqual([
            ["long", 3],
            ["row two", undefined],
            ["", undefined],
        ]);
        expect(firstTurns[0]?.text.endsWith("y…")).toBe(true);

        const rowOneAt = 1_700_000_000_000 + (serial + 2) * 1000;
        const longLast = setup(
            user("before") +
                row([{ type: "text", text: "row one" }], 1) +
                row([{ type: "text", text: "row two" }], 2) +
                row([{ type: "tool_use", id: "big-tool", name: "Write", input: { content: big } }], 3) +
                toolResult("big-tool", "done")
        );
        const last = transcriptAround({
            resolved: longLast.resolved,
            anchor: { kind: "receipt-time", provider: "claude", sessionId: "session", receivedAt: rowOneAt },
            radius: 1,
            before: 0,
            after: 1,
        });
        expect(last.around[0]?.text).toBe("row one");
        expect(last.around[0]?.usage?.outputTokens).toBe(3);
        expect(last.after.map((turn) => turn.text)).toEqual(["row two"]);
    });

    test("receipt time and missing native anchors are explicit fallbacks", () => {
        const fixture = setup(user("first") + user("nearest"));
        const receivedAt = 1_700_000_000_000 + serial * 1000;
        const anchor = { kind: "receipt-time" as const, provider: "claude" as const, sessionId: "session", receivedAt };
        const timed = transcriptAround({ resolved: fixture.resolved, anchor });
        expect(timed.status).toBe("receipt-time");
        expect(timed.around[0]?.text).toBe("nearest");
        const missing = transcriptAround({
            resolved: fixture.resolved,
            anchor: { ...anchor, kind: "native", messageId: "absent" },
        });
        expect(missing.status).toBe("native-not-found");
        expect(missing.around[0]?.text).toBe("nearest");
    });

    test("unanchored and mismatched identities do not read the file", () => {
        const resolved: ResolvedTranscript = {
            provider: "codex",
            source: "native",
            sessionId: "session",
            filePath: "/fixture/missing.jsonl",
        };
        expect(transcriptAround({ resolved, anchor: { kind: "unanchored", receivedAt: 1 } }).bytesRead).toBe(0);
        expect(() =>
            transcriptAround({
                resolved,
                anchor: { kind: "receipt-time", provider: "claude", sessionId: "session", receivedAt: 1 },
            })
        ).toThrow("different provider/session");
        expect(() =>
            transcriptAround({
                resolved,
                anchor: { kind: "receipt-time", provider: "codex", sessionId: "other", receivedAt: 1 },
            })
        ).toThrow("different provider/session");
    });

    test("caps reads and skips oversized, malformed and torn records without matching an ID in text", () => {
        const content =
            user("padding".repeat(30_000)) +
            "invalid\n" +
            assistant("mention fake-id") +
            user("after") +
            '{"type":"user"';
        const fixture = setup(content);
        const result = transcriptAround({
            resolved: fixture.resolved,
            maxBytes: 100_000,
            anchor: {
                kind: "native",
                provider: "claude",
                sessionId: "session",
                receivedAt: 1_700_000_000_000,
                messageId: "fake-id",
            },
        });
        expect(result.bytesRead).toBe(100_000);
        expect(result.fileSize).toBe(Buffer.byteLength(content));
        expect(result.status).toBe("native-not-found");
        expect(result.truncated).toBe(true);
        expect(result.skippedLines).toBeGreaterThanOrEqual(2);
        expect(
            [...result.before, ...result.around, ...result.after].some((turn) => turn.text === "mention fake-id")
        ).toBe(true);
        const oversized = transcriptAround({
            resolved: fixture.resolved,
            anchor: { kind: "receipt-time", provider: "claude", sessionId: "session", receivedAt: 1_700_000_000_000 },
        });
        expect(oversized.skippedLines).toBeGreaterThanOrEqual(3);
    });

    test("Codex uses call_id and never accepts a normalized ordinal as native ID", () => {
        const fixture = setup(
            [
                {
                    type: "event_msg",
                    timestamp: "2026-01-01T10:00:00Z",
                    payload: { type: "user_message", message: "before" },
                },
                {
                    type: "response_item",
                    timestamp: "2026-01-01T10:00:01Z",
                    payload: { type: "function_call", call_id: "native-call", name: "shell", arguments: "{}" },
                },
                {
                    type: "response_item",
                    timestamp: "2026-01-01T10:00:02Z",
                    payload: { type: "function_call_output", call_id: "native-call", output: "result" },
                },
            ]
                .map(line)
                .join("")
        );
        const resolved: ResolvedTranscript = { ...fixture.resolved, provider: "codex" };
        const anchor = {
            kind: "native" as const,
            provider: "codex" as const,
            sessionId: "session",
            receivedAt: Date.parse("2026-01-01T10:00:01Z"),
        };
        const result = transcriptAround({ resolved, anchor: { ...anchor, toolCallId: "native-call" } });
        expect(result.status).toBe("native");
        expect(result.around[0]?.tools[0]?.result).toBe("result");
        expect(transcriptAround({ resolved, anchor: { ...anchor, messageId: "codex-2" } }).status).toBe(
            "native-not-found"
        );
    });

    test("a specific Codex call wins over its distant turn marker and contradictory IDs remain unresolved", () => {
        const opening = line({
            type: "event_msg",
            timestamp: "2026-01-01T10:00:00Z",
            payload: { type: "task_started", turn_id: "native-turn" },
        });
        const middle = Array.from({ length: 50 }, (_, index) =>
            line({
                type: "event_msg",
                timestamp: "2026-01-01T10:00:01Z",
                payload: { type: "agent_message", message: `Intervening ${index} ${"x".repeat(6000)}` },
            })
        ).join("");
        const invocation = line({
            type: "response_item",
            timestamp: "2026-01-01T10:00:02Z",
            payload: { type: "function_call", call_id: "specific-call", name: "shell", arguments: "{}" },
        });
        const output = line({
            type: "response_item",
            timestamp: "2026-01-01T10:00:03Z",
            payload: { type: "function_call_output", call_id: "specific-call", output: "receipt saved" },
        });
        const fixture = setup(opening + middle + invocation + output);
        const resolved: ResolvedTranscript = { ...fixture.resolved, provider: "codex" };
        const anchor = {
            kind: "native" as const,
            provider: "codex" as const,
            sessionId: "session",
            receivedAt: Date.parse("2026-01-01T10:00:02Z"),
            turnId: "native-turn",
            toolCallId: "specific-call",
        };
        const result = transcriptAround({ resolved, anchor });
        expect(result.status).toBe("native");
        expect(result.anchorOffset).toBe(Buffer.byteLength(opening + middle));
        expect(result.around[0]?.tools[0]?.result).toBe("receipt saved");
        expect(transcriptAround({ resolved, anchor: { ...anchor, toolCallId: "absent-call" } }).status).toBe(
            "native-not-found"
        );
        expect(transcriptAround({ resolved, anchor: { ...anchor, turnId: "another-turn" } }).status).toBe(
            "native-not-found"
        );
        for (const skipped of ["malformed", "x".repeat(70_000)]) {
            writeFileSync(fixture.file, opening + skipped + "\n" + invocation + output);
            expect(transcriptAround({ resolved, anchor }).status).toBe("native-not-found");
            expect(transcriptAround({ resolved, anchor: { ...anchor, turnId: undefined } }).status).toBe("native");
        }
        expect(transcriptAround({ resolved, anchor, maxBytes: 1000 }).status).toBe("native-not-found");
        writeFileSync(
            fixture.file,
            opening +
                line({ type: "event_msg", payload: { type: "task_started", turn_id: "new-turn" } }) +
                invocation +
                output
        );
        expect(transcriptAround({ resolved, anchor }).status).toBe("native-not-found");
    });

    test("the matched native tool remains visible when the source message exceeds the tool display cap", () => {
        const fixture = setup(
            line({
                type: "assistant",
                uuid: "many-tools",
                timestamp: "2026-01-01T10:00:00Z",
                message: {
                    role: "assistant",
                    content: Array.from({ length: 20 }, (_, index) => ({
                        type: "tool_use",
                        id: `call-${index}`,
                        name: "Bash",
                        input: { command: "true" },
                    })),
                },
            })
        );
        const result = transcriptAround({
            resolved: fixture.resolved,
            anchor: { kind: "native", provider: "claude", sessionId: "session", receivedAt: 1, toolCallId: "call-19" },
        });
        expect(result.status).toBe("native");
        expect(result.around[0]?.tools).toHaveLength(12);
        expect(result.truncated).toBe(true);
        expect(result.around[0]?.tools.some((tool) => tool.id === "call-19")).toBe(true);
    });

    test("top-level Codex token usage records expose raw turn IDs but arbitrary fields do not", () => {
        const fixture = setup(
            line({
                type: "token_usage_record",
                timestamp: "2026-01-01T10:00:00Z",
                payload: { turn_id: "usage-turn", usage: {} },
            })
        );
        const resolved: ResolvedTranscript = { ...fixture.resolved, provider: "codex" };
        const anchor = {
            kind: "native" as const,
            provider: "codex" as const,
            sessionId: "session",
            receivedAt: Date.parse("2026-01-01T10:00:00Z"),
            turnId: "usage-turn",
        };
        expect(transcriptAround({ resolved, anchor }).status).toBe("native");
        writeFileSync(fixture.file, line({ type: "unrecognized", payload: { turn_id: "usage-turn" } }));
        expect(transcriptAround({ resolved, anchor }).status).toBe("native-not-found");
    });

    test("Claude supplied message and tool IDs must describe the same source record", () => {
        const fixture = setup(
            line({
                type: "assistant",
                uuid: "source-row",
                timestamp: "2026-01-01T10:00:00Z",
                message: {
                    id: "source-message",
                    role: "assistant",
                    content: [{ type: "tool_use", id: "source-call", name: "Bash", input: { command: "true" } }],
                },
            })
        );
        const anchor = {
            kind: "native" as const,
            provider: "claude" as const,
            sessionId: "session",
            receivedAt: Date.parse("2026-01-01T10:00:00Z"),
            messageId: "source-message",
            toolCallId: "source-call",
        };
        expect(transcriptAround({ resolved: fixture.resolved, anchor }).status).toBe("native");
        expect(
            transcriptAround({ resolved: fixture.resolved, anchor: { ...anchor, messageId: "different-message" } })
                .status
        ).toBe("native-not-found");
        expect(
            transcriptAround({ resolved: fixture.resolved, anchor: { ...anchor, toolCallId: "different-call" } }).status
        ).toBe("native-not-found");
    });

    test("Grok native tool IDs and seconds timestamps preserve receipt-time ordering", () => {
        const fixture = setup(
            [
                {
                    timestamp: 1_700_000_000,
                    params: { update: { sessionUpdate: "user_message", content: { type: "text", text: "before" } } },
                },
                {
                    timestamp: 1_700_000_010,
                    params: { update: { sessionUpdate: "tool_call", toolCallId: "grok-native", title: "shell" } },
                },
                {
                    timestamp: 1_700_000_011,
                    params: {
                        update: {
                            sessionUpdate: "tool_call_update",
                            toolCallId: "grok-native",
                            status: "completed",
                            content: { type: "text", text: "done" },
                        },
                    },
                },
            ]
                .map(line)
                .join("")
        );
        const resolved: ResolvedTranscript = { ...fixture.resolved, provider: "grok" };
        const anchor = {
            kind: "native" as const,
            provider: "grok" as const,
            sessionId: "session",
            receivedAt: 1_700_000_010_000,
            toolCallId: "grok-native",
        };
        const result = transcriptAround({ resolved, anchor });
        expect(result.status).toBe("native");
        expect(result.around[0]?.tools[0]?.result).toBe("done");
        expect(
            transcriptAround({ resolved, anchor: { ...anchor, kind: "receipt-time" } }).around[0]?.tools[0]?.id
        ).toBe("grok-native");
    });

    test("before and after counts are independent, bounded, and validated before reads", () => {
        const fixture = setup(user("before") + assistant("center", "count-tool") + user("after"));
        const anchor = {
            kind: "native" as const,
            provider: "claude" as const,
            sessionId: "session",
            receivedAt: 1,
            toolCallId: "count-tool",
        };
        const result = transcriptAround({ resolved: fixture.resolved, anchor, before: 0, after: 1 });
        expect(result.before).toEqual([]);
        expect(result.around[0]?.text).toBe("center");
        expect(result.after.map((turn) => turn.text)).toEqual(["after"]);
        expect(() => transcriptAround({ resolved: fixture.resolved, anchor, before: 11 })).toThrow("between 0 and 10");
        expect(() => transcriptAround({ resolved: fixture.resolved, anchor, after: 0.5 })).toThrow("between 0 and 10");
    });

    test("cancelled lookup aborts before reading and worker sources fail explicitly", () => {
        const fixture = setup(user("example"));
        const anchor = {
            kind: "receipt-time" as const,
            provider: "claude" as const,
            sessionId: "session",
            receivedAt: 1,
        };
        const controller = new AbortController();
        controller.abort();
        expect(() => transcriptAround({ resolved: fixture.resolved, anchor, signal: controller.signal })).toThrow();
        expect(transcriptAround({ resolved: { ...fixture.resolved, source: "worker" }, anchor }).status).toBe(
            "unsupported"
        );
    });
});

describe("searchTranscript without a buildable index", () => {
    test("a turn index that cannot be built is named with its error, not reported as still being built", async () => {
        const { resolved, dir } = setup(conversation(3));
        const size = spyOn(load, "transcriptByteSize").mockReturnValue(FULL_PARSE_MAX_BYTES);
        // A file where the index folder should be: every build fails when it saves.
        const blocked = `${dir}-not-a-folder`;
        writeFileSync(blocked, "");
        try {
            for (const query of ["answer", "ť"]) {
                const result = await searchTranscript(resolved, { query }, { minBytes: 0, dir: blocked });
                expect(result.incomplete).toBe("index-unavailable");
                expect(result.indexError).toContain("not-a-folder");
            }
        } finally {
            size.mockRestore();
        }
    });
});

describe("the prefix mark of a turn index", () => {
    const usageRow = (id: string, output: number) =>
        line({
            type: "assistant",
            uuid: id,
            timestamp: "2026-11-01T10:00:00Z",
            message: { id, role: "assistant", content: [{ type: "text", text: id }], usage: { output_tokens: output } },
        });
    const outputOf = (file: string, dir: string) => turnIndexFor(file, { minBytes: 0, dir })?.totals.outputTokens;
    /** Writes one digit over the `output_tokens` of the row that starts at `at`, and gives the file a new mtime. */
    const rewriteOutput = (file: string, at: number, output: number) => {
        const bytes = readFileSync(file);
        const digit = bytes.indexOf('"output_tokens":', at) + '"output_tokens":'.length;
        bytes.write(String(output), digit);
        writeFileSync(file, bytes);
        utimesSync(file, PINNED_MTIME + output, PINNED_MTIME + output);
    };

    test("a rewrite between the read of a page and the save of the index is seen by the next call", () => {
        const padding = line({ type: "queue-operation", pad: "p".repeat(8000) });
        const { file, dir } = setup(padding + usageRow("m1", 1) + padding);
        utimesSync(file, PINNED_MTIME, PINNED_MTIME);
        const parse = SafeJSON.parse;
        let rewritten = false;
        const spy = spyOn(SafeJSON, "parse").mockImplementation(((...args: Parameters<typeof parse>) => {
            if (!rewritten) {
                rewritten = true;
                rewriteOutput(file, padding.length, 9);
            }

            return parse(...args);
        }) as typeof parse);
        try {
            expect(outputOf(file, dir)).toBe(1);
        } finally {
            spy.mockRestore();
        }

        expect(outputOf(file, dir)).toBe(9);
    });

    test("above 16 MB a change between two samples keeps the totals, and one in a checked byte rebuilds them", () => {
        const MB = 1024 * 1024;
        /** A row that is no turn and ends at byte `end`. */
        const fill = (from: number, end: number) => {
            const empty = line({ type: "queue-operation", pad: "" });
            return line({ type: "queue-operation", pad: "p".repeat(end - from - empty.length) });
        };
        // One row in the part that is hashed whole, one in the sampled block at 18 MB, one between two samples.
        const starts = [MB, 18 * MB, 19 * MB + 512 * 1024];
        let text = "";
        for (const [i, start] of starts.entries()) {
            text += fill(text.length, start) + usageRow(`m${i}`, 1);
        }

        text += fill(text.length, 21 * MB);
        const { file, dir } = setup(text);
        utimesSync(file, PINNED_MTIME, PINNED_MTIME);
        expect(outputOf(file, dir)).toBe(3);

        rewriteOutput(file, starts[2], 9);
        expect(outputOf(file, dir)).toBe(3);
        appendFileSync(file, usageRow("m3", 1));
        expect(outputOf(file, dir)).toBe(4);

        rewriteOutput(file, starts[1], 5);
        expect(outputOf(file, dir)).toBe(16);
        // Growth does not hide a change in a checked byte either.
        rewriteOutput(file, starts[0], 7);
        appendFileSync(file, usageRow("m4", 1));
        expect(outputOf(file, dir)).toBe(23);
    });
});
