import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advise, cacheBreaks, readCalls, seatUsage } from "./arena";

const row = (id: string, ts: string, read: number, write: number) =>
    JSON.stringify({
        type: "assistant",
        timestamp: ts,
        message: {
            id,
            usage: {
                input_tokens: 2,
                cache_read_input_tokens: read,
                cache_creation_input_tokens: write,
                output_tokens: 100,
            },
        },
    });

describe("readCalls", () => {
    test("counts a response split over several rows once", () => {
        const dir = mkdtempSync(join(tmpdir(), "arena-"));
        const file = join(dir, "agent-x.jsonl");
        writeFileSync(
            file,
            [
                row("m1", "2026-12-01T10:00:00Z", 0, 60_000),
                row("m1", "2026-12-01T10:00:00Z", 0, 60_000),
                row("m2", "2026-12-01T10:01:00Z", 60_000, 2000),
            ].join("\n")
        );

        const calls = readCalls(file);

        expect(calls).toHaveLength(2);
        expect(calls[1].context).toBe(62_002);
    });
});

describe("cacheBreaks", () => {
    test("flags a call that re-writes the context after a long gap", () => {
        const calls = [
            { t: 0, input: 2, cacheRead: 100_000, cacheWrite: 1000, output: 10, context: 101_002 },
            { t: 400_000, input: 2, cacheRead: 0, cacheWrite: 101_500, output: 10, context: 101_502 },
        ];

        expect(cacheBreaks(calls)).toEqual([
            { at: new Date(400_000).toISOString(), gapSeconds: 400, contextBefore: 101_002, rewritten: 101_500 },
        ]);
    });

    test("ignores a warm call", () => {
        const calls = [
            { t: 0, input: 2, cacheRead: 100_000, cacheWrite: 1000, output: 10, context: 101_002 },
            { t: 60_000, input: 2, cacheRead: 101_000, cacheWrite: 500, output: 10, context: 101_502 },
        ];

        expect(cacheBreaks(calls)).toEqual([]);
    });
});

describe("advise", () => {
    const base = { seat: 1, contextTokens: 300_000, stateTokens: 20_000, warmSeconds: 270, freshStart: 66_000 };
    const done = { ts: "2026-12-01T10:00:00Z", event: "done" as const, seat: 1, phase: "round-1" };

    test("resumes while the cache is warm", () => {
        expect(advise({ ...base, lastDone: done, now: Date.parse("2026-12-01T10:03:00Z") }).advice).toBe("resume");
    });

    test("starts fresh when the cache is cold and the context is large", () => {
        expect(advise({ ...base, lastDone: done, now: Date.parse("2026-12-01T10:10:00Z") }).advice).toBe("fresh");
    });

    test("resumes a cold seat whose context is close to a fresh start", () => {
        const result = advise({
            ...base,
            contextTokens: 90_000,
            lastDone: done,
            now: Date.parse("2026-12-01T10:10:00Z"),
        });

        expect(result.advice).toBe("resume");
    });
});

describe("seatUsage", () => {
    test("splits tokens by phase and marks a cold resume that broke the cache", () => {
        const events = [
            { ts: "2026-12-01T10:00:00Z", event: "seat" as const, seat: 1, model: "opus" },
            { ts: "2026-12-01T10:00:00Z", event: "spawn" as const, seat: 1, phase: "blind", agent: "a1" },
            { ts: "2026-12-01T10:05:00Z", event: "done" as const, seat: 1, phase: "blind" },
            { ts: "2026-12-01T10:12:00Z", event: "resume" as const, seat: 1, phase: "round-1" },
        ];
        const calls = [
            {
                t: Date.parse("2026-12-01T10:01:00Z"),
                input: 2,
                cacheRead: 0,
                cacheWrite: 70_000,
                output: 10,
                context: 70_002,
            },
            {
                t: Date.parse("2026-12-01T10:04:00Z"),
                input: 2,
                cacheRead: 70_000,
                cacheWrite: 30_000,
                output: 10,
                context: 100_002,
            },
            {
                t: Date.parse("2026-12-01T10:12:05Z"),
                input: 2,
                cacheRead: 0,
                cacheWrite: 101_000,
                output: 10,
                context: 101_002,
            },
        ];

        const usage = seatUsage(events, 1, () => ({ calls, priced: { costUsd: 1.5 } }));

        expect(usage.phases.blind.calls).toBe(2);
        expect(usage.phases["round-1"].cacheWrite).toBe(101_000);
        expect(usage.resumes).toEqual([{ phase: "round-1", idleSeconds: 420, warm: false, brokeCache: true }]);
        expect(usage.costUsd).toBe(1.5);
    });
});
