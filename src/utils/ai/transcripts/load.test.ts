import { Database } from "bun:sqlite";
import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexNativeLinesToTurns, createCodexTurnParser } from "@genesiscz/utils/agent-sessions/readers/codex-turns";
import { compressBytes } from "@genesiscz/utils/compress/zstd";
import { SafeJSON } from "@genesiscz/utils/json";
import * as fileScan from "./file-scan";
import { readPrefixMark } from "./file-scan";
import { transcriptEnvelope, transcriptParser, transcriptSnapshot, transcriptTailEnvelope } from "./load";
import { readRecordsAppendOnly } from "./record-cache";
import type { ResolvedTranscript } from "./resolve";
import { flushScans, loadScan, saveScan } from "./scan-store";
import { foldTurnsAppendOnly } from "./turn-fold-cache";
import * as turnIndex from "./turn-index";

function fixtureRoot(): string {
    return mkdtempSync(join(tmpdir(), "gt-load-"));
}

/** The prefix mark of a whole file that holds exactly these bytes, read in one pass. */
function digestOf(file: string, bytes: string | Uint8Array): string {
    writeFileSync(file, bytes);
    const fd = fs.openSync(file, "r");
    try {
        return readPrefixMark(fd, fs.fstatSync(fd).size).finish().digest;
    } finally {
        fs.closeSync(fd);
    }
}

describe("transcriptEnvelope", () => {
    test("one native snapshot drains all pages with one read and refreshes on the next drain", async () => {
        const file = join(fixtureRoot(), "native.jsonl");
        const rows = Array.from({ length: 2001 }, (_, i) =>
            SafeJSON.stringify({
                type: "response_item",
                timestamp: "2026-09-01T10:00:00.000Z",
                payload: {
                    type: "message",
                    role: i % 2 ? "assistant" : "user",
                    content: [{ type: i % 2 ? "output_text" : "input_text", text: String(i) }],
                },
            })
        );
        writeFileSync(file, `${rows.join("\n")}\n`);
        const resolved: ResolvedTranscript = {
            provider: "codex",
            source: "native",
            sessionId: "fixture",
            filePath: file,
        };
        // One open of the file per snapshot: records are read through `readRecordsAppendOnly`.
        const reader = spyOn(fs, "openSync");
        try {
            const page = await transcriptSnapshot(resolved);
            const all = [
                page({ offset: 0, limit: 1000 }),
                page({ offset: 1000, limit: 1000 }),
                page({ offset: 2000, limit: 1000 }),
            ];
            expect(reader.mock.calls.filter(([path]) => path === file)).toHaveLength(1);
            expect(all.flatMap((item) => item.turns).map((turn) => turn.text)).toEqual(rows.map((_, i) => String(i)));
            expect(all.map((item) => item.nextOffset)).toEqual([1000, 2000, 2001]);
            writeFileSync(file, `${rows[0]}\n`);
            expect(page().turnCount).toBe(2001);
            expect((await transcriptSnapshot(resolved))().turnCount).toBe(1);
        } finally {
            reader.mockRestore();
        }
    });

    test("repeated pages of a transcript without a turn index parse it once, with session-wide positions", async () => {
        const file = join(fixtureRoot(), "paged.jsonl");
        const row = (i: number) =>
            SafeJSON.stringify({
                type: "response_item",
                timestamp: "2026-09-01T10:00:00.000Z",
                payload: {
                    type: "message",
                    role: i % 2 ? "assistant" : "user",
                    content: [{ type: i % 2 ? "output_text" : "input_text", text: String(i) }],
                },
            });
        writeFileSync(file, `${Array.from({ length: 5000 }, (_, i) => row(i)).join("\n")}\n`);
        const resolved: ResolvedTranscript = {
            provider: "codex",
            source: "native",
            sessionId: "paged",
            filePath: file,
        };
        const parser = await transcriptParser("codex");
        const whole = spyOn(parser, "fromFile");

        try {
            // The hub's Session Details: the newest turn, again, then a page at an offset, then "Load earlier".
            const tail = await transcriptEnvelope(resolved, { limit: 1 });
            const again = await transcriptEnvelope(resolved, { limit: 1 });
            const page = await transcriptEnvelope(resolved, { offset: 2500, limit: 2 });
            const earlier = await transcriptEnvelope(resolved, { offset: 0, limit: 1 });

            expect(whole).toHaveBeenCalledTimes(1);
            expect(tail).toMatchObject({ turnCount: 5000, nextOffset: 5000 });
            expect(tail.turns.map((turn) => turn.text)).toEqual(["4999"]);
            expect(again.turns.map((turn) => turn.text)).toEqual(["4999"]);
            expect(page).toMatchObject({ turnCount: 5000, nextOffset: 2502 });
            expect(page.turns.map((turn) => turn.text)).toEqual(["2500", "2501"]);
            expect(earlier.turns.map((turn) => turn.text)).toEqual(["0"]);

            // A write is seen at once: the grown file is read again, and its new turn counts.
            appendFileSync(file, `${row(5000)}\n`);
            const grown = await transcriptEnvelope(resolved, { limit: 1 });
            expect(grown).toMatchObject({ turnCount: 5001, nextOffset: 5001 });
            expect(grown.turns.map((turn) => turn.text)).toEqual(["5000"]);
            expect(whole).toHaveBeenCalledTimes(2);
        } finally {
            whole.mockRestore();
        }
    });

    test("a bounded tail read of a large transcript with no turn index parses only its end, never every turn", async () => {
        const file = join(fixtureRoot(), "large.jsonl");
        const rows = Array.from({ length: 5000 }, (_, i) =>
            SafeJSON.stringify({
                type: "response_item",
                timestamp: "2026-09-01T10:00:00.000Z",
                payload: {
                    type: "message",
                    role: i % 2 ? "assistant" : "user",
                    content: [{ type: i % 2 ? "output_text" : "input_text", text: String(i) }],
                },
            })
        );
        writeFileSync(file, `${rows.join("\n")}\n`);
        const resolved: ResolvedTranscript = {
            provider: "codex",
            source: "native",
            sessionId: "fixture",
            filePath: file,
        };
        const parser = await transcriptParser("codex");
        const whole = spyOn(parser, "fromFile");
        const window = spyOn(parser, "fromLines");

        try {
            const page = await transcriptEnvelope(
                resolved,
                { limit: 1 },
                { boundedTail: true, tailMinBytes: 1, tailWindows: [4096, 65_536] }
            );

            expect(page.turns.map((turn) => turn.text)).toEqual(["4999"]);
            expect(whole).not.toHaveBeenCalled();
            const parsed = window.mock.calls.reduce((sum, [, lines]) => sum + lines.length, 0);
            expect(parsed).toBeGreaterThan(0);
            expect(parsed).toBeLessThan(rows.length / 10);
            // A window knows no session-wide position: no turn count, no totals, and it says so.
            expect(page).toMatchObject({ window: "tail", truncated: true, terminated: null });
            expect(page.turnCount).toBeUndefined();
            expect(page.totals).toBeUndefined();

            // Without the opt-in (the hub's paging and live follow), the page keeps its session-wide positions.
            const exact = await transcriptEnvelope(resolved, { limit: 1 });
            expect(exact).toMatchObject({ turnCount: 5000, nextOffset: 5000 });
            expect(exact.window).toBeUndefined();
        } finally {
            whole.mockRestore();
            window.mockRestore();
        }
    });

    test("a caller that takes an incomplete tail never parses the whole file when no window holds the page", async () => {
        const file = join(fixtureRoot(), "long-turns.jsonl");
        const rows = Array.from({ length: 200 }, (_, i) =>
            SafeJSON.stringify({
                type: "response_item",
                timestamp: "2026-09-01T10:00:00.000Z",
                payload: {
                    type: "message",
                    role: i % 2 ? "assistant" : "user",
                    content: [{ type: i % 2 ? "output_text" : "input_text", text: `${i} ${"x".repeat(500)}` }],
                },
            })
        );
        writeFileSync(file, `${rows.join("\n")}\n`);
        const resolved: ResolvedTranscript = {
            provider: "codex",
            source: "native",
            sessionId: "fixture",
            filePath: file,
        };
        const windows = { tailMinBytes: 1, tailWindows: [1024, 2048] };

        expect(await transcriptTailEnvelope(resolved, 50, windows)).toBeNull();
        const tail = await transcriptTailEnvelope(resolved, 50, { ...windows, incomplete: true });
        expect(tail).toMatchObject({ window: "tail", truncated: true });
        expect(tail?.turns.length).toBeGreaterThan(0);
        expect(tail?.turns.length).toBeLessThan(50);
        expect(tail?.turns.at(-1)?.text.startsWith("199 ")).toBe(true);
    });

    test("a tail read since a time returns every turn of the window, and parses only as far back as it reaches", async () => {
        const file = join(fixtureRoot(), "since.jsonl");
        const start = Date.parse("2026-09-01T10:00:00.000Z");
        const rows = Array.from({ length: 5000 }, (_, i) =>
            SafeJSON.stringify({
                type: "response_item",
                timestamp: new Date(start + i * 1_000).toISOString(),
                payload: {
                    type: "message",
                    role: i % 2 ? "assistant" : "user",
                    content: [{ type: i % 2 ? "output_text" : "input_text", text: String(i) }],
                },
            })
        );
        writeFileSync(file, `${rows.join("\n")}\n`);
        const resolved: ResolvedTranscript = {
            provider: "codex",
            source: "native",
            sessionId: "fixture",
            filePath: file,
        };
        const parser = await transcriptParser("codex");
        const window = spyOn(parser, "fromLines");
        const windows = { tailMinBytes: 1, tailWindows: [4096, 65_536] };

        try {
            // More turns fall in the window than the smallest tail holds: a wider window is read, none is dropped.
            const since = await transcriptTailEnvelope(resolved, 0, { ...windows, since: start + 4900 * 1_000 });
            expect(since?.turns.map((turn) => turn.text)).toEqual(
                Array.from({ length: 100 }, (_, i) => String(4900 + i))
            );
            const parsed = window.mock.calls.reduce((sum, [, lines]) => sum + lines.length, 0);
            expect(parsed).toBeLessThan(rows.length / 10);

            // No window short of the whole file reaches back that far: the caller parses the whole transcript.
            expect(await transcriptTailEnvelope(resolved, 0, { ...windows, since: start })).toBeNull();
        } finally {
            window.mockRestore();
        }
    });

    test("a read that skips the turn index never asks for one", async () => {
        const file = join(fixtureRoot(), "skip.jsonl");
        const line = SafeJSON.stringify({
            type: "response_item",
            timestamp: "2026-09-01T10:00:00.000Z",
            payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
        });
        writeFileSync(file, `${line}\n`);
        const resolved: ResolvedTranscript = {
            provider: "codex",
            source: "native",
            sessionId: "fixture",
            filePath: file,
        };
        const index = spyOn(turnIndex, "indexedClaudeEnvelope");

        try {
            const read = await transcriptEnvelope(resolved, { limit: 2 }, { skipTurnIndex: true });
            expect(read.turns.map((turn) => turn.text)).toEqual(["hi"]);
            expect(index).not.toHaveBeenCalled();

            await transcriptEnvelope(resolved, { limit: 2 });
            expect(index).toHaveBeenCalledTimes(1);
        } finally {
            index.mockRestore();
        }
    });

    test("loads grok native ACP updates into assistant turns", async () => {
        const root = fixtureRoot();
        const file = join(root, "updates.jsonl");
        writeFileSync(
            file,
            [
                SafeJSON.stringify({
                    timestamp: 1_700_000_000,
                    params: {
                        update: {
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text: "listing" },
                        },
                    },
                }),
                SafeJSON.stringify({
                    timestamp: 1_700_000_001,
                    params: { update: { sessionUpdate: "turn_completed" } },
                }),
            ].join("\n")
        );
        const resolved: ResolvedTranscript = {
            provider: "grok",
            source: "native",
            sessionId: "sess",
            filePath: file,
        };
        const envelope = await transcriptEnvelope(resolved);
        expect(envelope.provider).toBe("grok");
        expect(envelope.turns[0]?.text).toBe("listing");
        expect(envelope.filePath).toBe(file);
        expect(envelope.byteSize).toBeGreaterThan(0);
    });

    test("skips malformed JSONL in the loader, not only in converters", async () => {
        const root = fixtureRoot();
        const file = join(root, "updates.jsonl");
        writeFileSync(
            file,
            [
                "not json",
                '{"params":',
                SafeJSON.stringify({
                    timestamp: 1_700_000_000,
                    params: {
                        update: {
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text: "ok" },
                        },
                    },
                }),
                SafeJSON.stringify({
                    timestamp: 1_700_000_001,
                    params: { update: { sessionUpdate: "turn_completed" } },
                }),
            ].join("\n")
        );
        const envelope = await transcriptEnvelope({
            provider: "grok",
            source: "native",
            sessionId: "sess",
            filePath: file,
        });
        expect(envelope.turns[0]?.text).toBe("ok");
    });

    test("loads codex GT events and native rollout lines", async () => {
        const root = fixtureRoot();
        mkdirSync(root, { recursive: true });
        const gtFile = join(root, "gt.jsonl");
        writeFileSync(
            gtFile,
            `${SafeJSON.stringify({
                seq: 1,
                ts: "2026-08-27T20:00:00.000Z",
                source: "app-server",
                method: "item/agentMessage/delta",
                params: { delta: "from gt" },
            })}\n`
        );
        const gt = await transcriptEnvelope({
            provider: "codex",
            source: "worker",
            sessionId: "gt",
            filePath: gtFile,
        });
        expect(gt.turns[0]?.text).toContain("from gt");

        const nativeFile = join(root, "native.jsonl");
        writeFileSync(
            nativeFile,
            `${SafeJSON.stringify({
                type: "event_msg",
                timestamp: "2026-08-27T20:00:00.000Z",
                payload: { type: "agent_message", message: "from native" },
            })}\n`
        );
        const native = await transcriptEnvelope({
            provider: "codex",
            source: "native",
            sessionId: "nat",
            filePath: nativeFile,
        });
        expect(native.turns[0]?.text).toBe("from native");
    });
});

const recordCacheRoot = mkdtempSync(join(tmpdir(), "gt-record-cache-"));
const line = (n: number) => `{"type":"event","n":${n},"text":"${"x".repeat(n % 7)}"}`;
const read = (path: string) => readRecordsAppendOnly(path, { minCacheBytes: 0 });

describe("readRecordsAppendOnly", () => {
    test("appends, an unfinished last line and its completion read like a fresh file", () => {
        const path = join(recordCacheRoot, "growing.jsonl");
        writeFileSync(path, `${line(1)}\n${line(2)}\n`);
        expect(read(path).map((record) => record.n)).toEqual([1, 2]);

        appendFileSync(path, `${line(3)}\n{"type":"event","n":4`);
        // The half-written record is not a record yet, and is not kept.
        expect(read(path).map((record) => record.n)).toEqual([1, 2, 3]);

        appendFileSync(path, `,"text":""}\n${line(5)}`);
        // A last line with no newline yet still counts, as a full read counts it.
        expect(read(path).map((record) => record.n)).toEqual([1, 2, 3, 4, 5]);
        appendFileSync(path, `\n${line(6)}\n`);
        expect(read(path).map((record) => record.n)).toEqual([1, 2, 3, 4, 5, 6]);
    });

    test("a rewrite in place, a replaced file and a missing file start over", () => {
        const path = join(recordCacheRoot, "rewritten.jsonl");
        writeFileSync(path, `${line(1)}\n${line(2)}\n`);
        expect(read(path).map((record) => record.n)).toEqual([1, 2]);
        writeFileSync(path, `${line(7)}\n${line(8)}\n${line(9)}\n`);
        expect(read(path).map((record) => record.n)).toEqual([7, 8, 9]);

        const other = join(recordCacheRoot, "other.jsonl");
        writeFileSync(other, `${line(10)}\n`);
        renameSync(other, path);
        expect(read(path).map((record) => record.n)).toEqual([10]);
        // An unreadable file is an error, as the whole-file read was; `readRecords` returns [] for a missing one.
        expect(() => read(join(recordCacheRoot, "missing.jsonl"))).toThrow(/ENOENT/);
    });

    test("a file outside the cacheable size window is parsed whole with no prefix hashing", () => {
        const path = join(recordCacheRoot, "small.jsonl");
        writeFileSync(path, `${line(1)}\n${line(2)}`);
        const marker = spyOn(fileScan, "readPrefixMark");
        try {
            // The default window starts at 8 MB: this file is never cached, so its prefix is never hashed.
            expect(readRecordsAppendOnly(path).map((record) => record.n)).toEqual([1, 2]);
            expect(readRecordsAppendOnly(path).map((record) => record.n)).toEqual([1, 2]);
            expect(marker).not.toHaveBeenCalled();
            // Positive control: the same file inside the window does hash its prefix.
            readRecordsAppendOnly(path, { minCacheBytes: 0 });
            expect(marker).toHaveBeenCalled();
        } finally {
            marker.mockRestore();
        }
    });
});

describe("foldTurnsAppendOnly", () => {
    const row = (role: "user" | "assistant", text: string) =>
        `${SafeJSON.stringify({
            type: "response_item",
            timestamp: "2026-10-08T05:00:00.000Z",
            payload: {
                type: "message",
                role,
                content: [{ type: role === "user" ? "input_text" : "output_text", text }],
            },
        })}\n`;
    const call = (id: string) =>
        `${SafeJSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: id, name: "exec_command", arguments: '{"cmd":"ls"}' } })}\n`;
    const output = (id: string) =>
        `${SafeJSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: id, output: "done" } })}\n`;
    const fold = (file: string) => foldTurnsAppendOnly(file, createCodexTurnParser, { minBytes: 0 });
    const full = (file: string) => codexNativeLinesToTurns(fs.readFileSync(file, "utf8").split("\n"));

    test("matches a full parse after appends, a result arriving for an earlier call, and a rewrite in place", () => {
        const file = join(fixtureRoot(), "rollout.jsonl");
        writeFileSync(file, row("user", "first") + row("assistant", "one") + call("c1"));
        expect(fold(file)).toEqual(full(file));

        appendFileSync(file, row("assistant", "two") + output("c1") + row("user", "second"));
        expect(fold(file)).toEqual(full(file));
        expect(
            fold(file)
                ?.flatMap((turn) => turn.tools)
                .map((tool) => tool.result)
        ).toEqual(["done"]);

        // Same inode, longer than before, other first bytes: only the byte mark tells, and it is read again.
        const longer = Array.from({ length: 8 }, (_, i) => row("assistant", `rewritten ${i}`)).join("");
        writeFileSync(file, row("user", "rewritten and longer than before") + longer);
        expect(fs.statSync(file).size).toBeGreaterThan(900);
        expect(fold(file)).toEqual(full(file));
        expect(fold(file)?.[0]?.text).toBe("rewritten and longer than before");
    });

    test("bounds cold reads and parser batches while preserving lines spanning chunks and partial UTF-8 tails", () => {
        const file = join(fixtureRoot(), "chunked-rollout.jsonl");
        const largeText = "🙂žluťoučký".repeat(40_000);
        const complete =
            Array.from({ length: 1_400 }, (_, i) => row(i % 2 ? "assistant" : "user", `turn ${i}`)).join("") +
            "\nnot JSON\n" +
            row("assistant", largeText) +
            call("chunked-call");
        const tail = Buffer.from(row("user", "partial 🙂 message"));
        const split = tail.indexOf(Buffer.from("🙂")) + 2;
        writeFileSync(file, Buffer.concat([Buffer.from(complete), tail.subarray(0, split)]));
        const pushSizes: number[] = [];
        let creations = 0;
        const create = () => {
            creations += 1;
            const parser = createCodexTurnParser();
            return {
                push(records: readonly unknown[]) {
                    pushSizes.push(records.length);
                    parser.push(records);
                },
                snapshot: () => parser.snapshot(),
            };
        };
        const reader = spyOn(fs, "readSync");
        let parsed: ReturnType<typeof fold>;
        try {
            parsed = foldTurnsAppendOnly(file, create, { minBytes: 0 });
            expect(Math.max(...reader.mock.calls.map((args) => args[1].byteLength))).toBeLessThanOrEqual(256 * 1024);
            expect(Math.max(...pushSizes)).toBeLessThanOrEqual(256);
        } finally {
            reader.mockRestore();
        }

        expect(parsed).toEqual(full(file));
        expect(parsed?.some((turn) => turn.text.includes(largeText))).toBe(true);
        appendFileSync(file, Buffer.concat([tail.subarray(split), Buffer.from(output("chunked-call"))]));
        expect(foldTurnsAppendOnly(file, create, { minBytes: 0 })).toEqual(full(file));
        expect(creations).toBe(1);
        expect(
            fold(file)
                ?.flatMap((turn) => turn.tools)
                .find((tool) => tool.id === "chunked-call")?.result
        ).toBe("done");
    });

    test("leaves a complete last line without its newline, and an app-server event file, to the full parse", () => {
        const file = join(fixtureRoot(), "rollout.jsonl");
        writeFileSync(file, row("user", "first") + row("assistant", "done").trimEnd());
        expect(fold(file)).toBeNull();
        appendFileSync(file, "\n");
        expect(fold(file)).toEqual(full(file));

        const events = join(fixtureRoot(), "events.jsonl");
        writeFileSync(events, `${SafeJSON.stringify({ method: "item/completed", params: {} })}\n`);
        expect(fold(events)).toBeNull();
    });

    test("files below the size threshold are left to the full parse", () => {
        const file = join(fixtureRoot(), "small.jsonl");
        writeFileSync(file, row("user", "hi"));
        expect(foldTurnsAppendOnly(file, createCodexTurnParser)).toBeNull();
    });
});

describe("verified prefix continuation", () => {
    test("a recent unchanged record file performs no prefix reads after its first verification", () => {
        const file = join(fixtureRoot(), "recent.jsonl");
        writeFileSync(file, `${SafeJSON.stringify({ text: "x".repeat(4096) })}\n`);
        const first = readRecordsAppendOnly(file, { minCacheBytes: 0 });
        const reader = spyOn(fs, "readSync");
        try {
            expect(readRecordsAppendOnly(file, { minCacheBytes: 0 })).toEqual(first);
            expect(readRecordsAppendOnly(file, { minCacheBytes: 0 })).toEqual(first);
            expect(reader).not.toHaveBeenCalled();
        } finally {
            reader.mockRestore();
        }
    });

    test("same-size middle rewrites invalidate a recent cached prefix even with its mtime restored", () => {
        const file = join(fixtureRoot(), "same-size.jsonl");
        const row = (text: string) => `${SafeJSON.stringify({ pad: "x".repeat(256), text, tail: "x".repeat(256) })}\n`;
        writeFileSync(file, row("before"));
        const status = statSync(file);
        expect(readRecordsAppendOnly(file, { minCacheBytes: 0 })[0]?.text).toBe("before");
        writeFileSync(file, row("after!"));
        utimesSync(file, status.atime, status.mtime);
        expect(readRecordsAppendOnly(file, { minCacheBytes: 0 })[0]?.text).toBe("after!");
    });

    test("the continuation hashes only committed new bytes and drops a generation changed during parsing", () => {
        const file = join(fixtureRoot(), "during-read.jsonl");
        writeFileSync(file, "old\n");
        const fd = fs.openSync(file, "r");
        try {
            const prefix = readPrefixMark(fd, 4);
            appendFileSync(file, "new\npartial");
            prefix.update(Buffer.from("new\n"));
            const checkpoint = prefix.finish();
            expect(checkpoint.stable).toBe(false);
            expect(checkpoint.digest).toBe(digestOf(join(fixtureRoot(), "committed.jsonl"), "old\nnew\n"));
            const reader = spyOn(fs, "readSync");
            try {
                expect(readPrefixMark(fd, 8).finish().stable).toBe(true);
                expect(reader).toHaveBeenCalled();
            } finally {
                reader.mockRestore();
            }
        } finally {
            fs.closeSync(fd);
        }
    });
});

describe("the prefix mark", () => {
    // Not valid JSON on purpose: the mark hashes bytes. About 300 KB, so it crosses many 4 KB blocks.
    const content = Buffer.from(Array.from({ length: 6000 }, (_, i) => `line ${i} ${"y".repeat(i % 97)}\n`).join(""));

    test("gives the same digest for any split of the same bytes, across block boundaries", () => {
        const whole = digestOf(join(fixtureRoot(), "whole.jsonl"), content);
        const file = join(fixtureRoot(), "split.jsonl");
        writeFileSync(file, content);
        const fd = fs.openSync(file, "r");
        try {
            for (const start of [0, 1, 65_535, 65_536, 70_001]) {
                const prefix = readPrefixMark(fd, start);
                for (let at = start, step = 1; at < content.length; at += step, step = (step * 7 + 3) % 90_001) {
                    prefix.update(content.subarray(at, Math.min(content.length, at + step)));
                }

                expect(prefix.finish().digest).toBe(whole);
            }
        } finally {
            fs.closeSync(fd);
        }
    });

    test("tells a one-byte edit in the middle and a shorter prefix apart from the original", () => {
        const whole = digestOf(join(fixtureRoot(), "original.jsonl"), content);
        const edited = Buffer.from(content);
        edited[150_000] = edited[150_000] === 0x41 ? 0x42 : 0x41;
        expect(digestOf(join(fixtureRoot(), "edited.jsonl"), edited)).not.toBe(whole);
        expect(digestOf(join(fixtureRoot(), "shorter.jsonl"), content.subarray(0, content.length - 1))).not.toBe(whole);
    });

    test("a long prefix is checked with a bounded read, and a moved, cut or sampled byte still tells", () => {
        const MB = 1024 * 1024;
        // Lines of different lengths, so that no shift of the bytes gives the same blocks again.
        const line = (i: number) => `${i} ${"z".repeat(1000 + (i % 977))}\n`;
        const long = Buffer.from(Array.from({ length: 29_000 }, (_, i) => line(i)).join(""));
        expect(long.length).toBeGreaterThan(40 * MB);
        const file = join(fixtureRoot(), "long.jsonl");
        const whole = digestOf(file, long);

        const fd = fs.openSync(file, "r");
        try {
            for (const start of [0, 5000, 16 * MB - 1, 16 * MB, 16 * MB + 4096, 20 * MB + 77, long.length - 3]) {
                const prefix = readPrefixMark(fd, start);
                for (let at = start; at < long.length; at += 3 * MB + 11) {
                    prefix.update(long.subarray(at, at + 3 * MB + 11));
                }

                expect(prefix.finish().digest).toBe(whole);
            }

            const reader = spyOn(fs, "readSync");
            try {
                readPrefixMark(fd, long.length - 5000);
                const read = reader.mock.results.reduce((sum, call) => sum + Number(call.value), 0);
                expect(read).toBeGreaterThan(16 * MB);
                expect(read).toBeLessThan(16.3 * MB);
            } finally {
                reader.mockRestore();
            }
        } finally {
            fs.closeSync(fd);
        }

        const other = join(fixtureRoot(), "long-other.jsonl");
        const at = 30 * MB + 12_345;
        const inserted = Buffer.concat([long.subarray(0, at), Buffer.from("!"), long.subarray(at, long.length - 1)]);
        expect(inserted.length).toBe(long.length);
        expect(digestOf(other, inserted)).not.toBe(whole);
        for (const edited of [30 * MB + 100, long.length - 5000, long.length - 1, 10 * MB + 5]) {
            const copy = Buffer.from(long);
            copy[edited] = copy[edited] === 0x41 ? 0x42 : 0x41;
            expect(digestOf(other, copy)).not.toBe(whole);
        }
    });

    test("a file whose generation did not move reuses its verified hash and reads nothing", () => {
        const file = join(fixtureRoot(), "reused.jsonl");
        writeFileSync(file, content);
        const fd = fs.openSync(file, "r");
        try {
            const first = readPrefixMark(fd, content.length).finish();
            expect(first.stable).toBe(true);
            const reader = spyOn(fs, "readSync");
            try {
                expect(readPrefixMark(fd, content.length).finish().digest).toBe(first.digest);
                expect(reader).not.toHaveBeenCalled();
            } finally {
                reader.mockRestore();
            }
        } finally {
            fs.closeSync(fd);
        }
    });
});

describe("a compressed Codex rollout (.jsonl.zst, one zstd frame as Codex 0.164 writes it)", () => {
    const at = "2026-10-16T18:00:00.000Z";
    const item = (payload: Record<string, unknown>) =>
        SafeJSON.stringify({ type: "response_item", timestamp: at, payload });
    const message = (role: "user" | "assistant", text: string) =>
        item({ type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] });
    const text = `${[
        SafeJSON.stringify({
            type: "session_meta",
            timestamp: at,
            payload: { id: "fixture", base_instructions: { text: "x".repeat(20_000) } },
        }),
        SafeJSON.stringify({ type: "turn_context", timestamp: at, payload: { model: "gpt-fixture" } }),
        message("user", "first"),
        item({ type: "function_call", call_id: "c1", name: "exec_command", arguments: '{"cmd":"ls"}' }),
        item({ type: "function_call_output", call_id: "c1", output: "done" }),
        message("assistant", "first answer"),
        message("user", "second žluťoučký"),
        message("assistant", "second answer"),
    ].join("\n")}\n`;

    function pair(): { plain: string; zst: string } {
        const plain = join(fixtureRoot(), "rollout-2026-10-16T18-00-00-fixture.jsonl");
        writeFileSync(plain, text);
        const zst = `${plain}.zst`;
        writeFileSync(zst, compressBytes(text));
        return { plain, zst };
    }

    const resolvedOf = (filePath: string): ResolvedTranscript => ({
        provider: "codex",
        source: "native",
        sessionId: "fixture",
        filePath,
    });

    test("loads the same turns as its plain form", async () => {
        const { plain, zst } = pair();
        const expected = await transcriptEnvelope(resolvedOf(plain));
        const actual = await transcriptEnvelope(resolvedOf(zst));

        expect(expected.turns.length).toBeGreaterThan(2);
        expect(actual.turns).toEqual(expected.turns);
        expect(actual.turnCount).toBe(expected.turnCount);
    });

    test("records and the turn fold read its decompressed lines; a small one is left to the full parse", () => {
        const { plain, zst } = pair();
        const full = codexNativeLinesToTurns(fs.readFileSync(plain, "utf8").split("\n"));

        expect(readRecordsAppendOnly(zst)).toEqual(readRecordsAppendOnly(plain));
        expect(readRecordsAppendOnly(zst)).toHaveLength(8);
        expect(foldTurnsAppendOnly(zst, createCodexTurnParser, { minBytes: 0 })).toEqual(full);
        // The size gate counts decompressed bytes, as the plain form's stat does.
        expect(foldTurnsAppendOnly(zst, createCodexTurnParser)).toBeNull();
    });
});

describe("the scan store", () => {
    const scan = { ino: 1, generation: "g", committed: 10, mark: "m", state: { count: 2 } };
    const keep = (path: string) => {
        saveScan("test@1", path, scan);
        flushScans();
    };

    test("a row older than its 30 days is not handed out, although no flush has pruned it yet", () => {
        const path = join(fixtureRoot(), "old.jsonl");
        keep(path);
        expect(loadScan("test@1", path)).toEqual(scan);
        try {
            setSystemTime(new Date(Date.now() + 31 * 24 * 3_600_000));
            expect(loadScan("test@1", path)).toBeNull();
        } finally {
            setSystemTime();
        }
    });

    test("a query that failed on the open connection leaves the store alone for a minute", () => {
        const path = join(fixtureRoot(), "busy.jsonl");
        keep(path);
        const query = spyOn(Database.prototype, "query").mockImplementationOnce(() => {
            throw new Error("database is locked");
        });
        try {
            expect(loadScan("test@1", path)).toBeNull();
            expect(loadScan("test@1", path)).toBeNull();
            expect(query).toHaveBeenCalledTimes(1);
            setSystemTime(new Date(Date.now() + 61_000));
            expect(loadScan("test@1", path)).toEqual(scan);
        } finally {
            query.mockRestore();
            setSystemTime();
        }
    });
});
