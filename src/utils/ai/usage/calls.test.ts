import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { APICallError, type LanguageModel } from "ai";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { z } from "zod";
import type { AccountEntry } from "../config/schema";
import { callLLMStructured, coreChat } from "../core/call";
import { failureWords } from "../core/failure-words";
import { callRuns } from "./call-runs";
import { queryCalls } from "./calls";
import { queryUsage } from "./query";
import { recordUsage } from "./record";

const ACCOUNTS = [
    { id: "acc_work", name: "work", provider: "anthropic-sub", billing: { mode: "subscription" } },
    { id: "acc_key", name: "personal", provider: "anthropic", billing: { mode: "metered" } },
] as unknown as AccountEntry[];

let home: string;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "usage-calls-"));
    env.testing.set("GENESIS_TOOLS_HOME", home);
});

afterEach(() => {
    env.testing.unset("GENESIS_TOOLS_HOME");
});

interface Row {
    app?: string;
    at: string;
    use?: string;
    run?: string;
    accountId?: string;
    costUsd?: number;
}

async function row({ at, use, run, accountId = "acc_work", costUsd = 0.01, app = "clips" }: Row): Promise<void> {
    await recordUsage({
        at,
        app,
        accountId,
        provider: accountId === "acc_key" ? "anthropic" : "anthropic-sub",
        modelId: "claude-sonnet",
        inputTokens: 4,
        outputTokens: 300,
        costUsd,
        meta: {
            cacheReadTokens: 10,
            cacheWriteTokens: 1000,
            ...(use ? { use, run, about: "It writes the script." } : {}),
        },
    });
}

function calls(options: Parameters<typeof queryCalls>[0] = {}) {
    return queryCalls(
        { since: "2026-03-01T00:00:00Z", until: "2026-03-03T00:00:00Z", ...options },
        { accounts: async () => ACCOUNTS, now: new Date("2026-03-03T00:00:00Z") }
    );
}

describe("queryCalls", () => {
    test("sums cached tokens, groups by work and account, and lists the runs newest first", async () => {
        await row({ at: "2026-03-01T10:00:00Z", use: "script", run: "r1" });
        await row({ at: "2026-03-01T10:01:00Z", use: "script", run: "r1" });
        await row({ at: "2026-03-01T11:00:00Z", use: "script", run: "r2" });
        await row({ at: "2026-03-01T12:00:00Z", accountId: "acc_key", costUsd: 0.5 });
        await recordUsage({
            at: "2026-03-01T13:00:00Z",
            app: "claude",
            accountId: "acc_work",
            provider: "anthropic-sub",
            modelId: "claude-sonnet",
            inputTokens: 0,
            outputTokens: 0,
            meta: { kind: "bucket-snapshot" },
        });

        const envelope = await calls();

        expect(envelope.schema).toBe("usage.calls@1");
        expect(envelope.data.total).toMatchObject({ calls: 4, tokens: 4 * 1314, unpriced: 0 });
        expect(envelope.data.rows.map((r) => [r.use, r.accountName, r.costs, r.runs, r.calls])).toEqual([
            [null, "personal", "money", 0, 1],
            ["script", "work", "plan", 2, 3],
        ]);
        expect(envelope.data.runs.map((r) => [r.run, r.tokens, r.accountIds, r.accountNames])).toEqual([
            ["r2", 1314, ["acc_work"], ["work"]],
            ["r1", 2628, ["acc_work"], ["work"]],
        ]);
        expect(envelope.warnings.map((w) => w.code)).toEqual(["sessions-under-spend"]);
    });

    test("narrows to a tool, an account and a number of runs", async () => {
        await row({ at: "2026-03-01T10:00:00Z", use: "script", run: "r1" });
        await row({ at: "2026-03-01T11:00:00Z", use: "script", run: "r2", accountId: "acc_key" });

        expect((await calls({ tool: ["ask"] })).data.total.calls).toBe(0);
        expect((await calls({ account: ["personal"] })).data.runs.map((r) => r.run)).toEqual(["r2"]);
        expect((await calls({ runs: "1" })).data.runs.map((r) => r.run)).toEqual(["r2"]);
    });
});

describe("accounts of queryCalls", () => {
    test("a free account is not said to be in a plan", async () => {
        await row({ at: "2026-03-01T10:00:00Z" });
        const { data } = await queryCalls(
            { since: "2026-03-01T00:00:00Z", until: "2026-03-03T00:00:00Z" },
            {
                accounts: async () => [{ ...ACCOUNTS[0], billing: { mode: "free" } }],
                now: new Date("2026-03-03T00:00:00Z"),
            }
        );
        expect(data.rows[0]?.costs).toBe("unknown");
    });

    test("a cost that no provider named is counted as an estimate", async () => {
        const paid = { accountId: "acc_key", provider: "anthropic", inputTokens: 4, outputTokens: 3 };
        const usage = { ...paid, app: "clips", modelId: "claude-sonnet" };
        await recordUsage({ ...usage, at: "2026-03-01T10:00:00Z", costUsd: 0.01 });
        await recordUsage({ ...usage, at: "2026-03-01T10:01:00Z", costUsd: 0.02, costSource: "catalog" });
        const { rows, total } = (await calls({})).data;
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ costs: "money", calls: 2, estimated: 1 });
        expect(total.estimated).toBe(1);
    });

    test("an account is picked with its provider, not by its id alone", async () => {
        const usage = { app: "clips", modelId: "claude-sonnet", inputTokens: 4, outputTokens: 3, costUsd: 0.01 };
        await recordUsage({ ...usage, at: "2026-03-01T10:00:00Z", accountId: "gone", provider: "anthropic" });
        await recordUsage({ ...usage, at: "2026-03-01T10:01:00Z", accountId: "gone", provider: "xai" });
        expect((await calls({ account: ["anthropic/gone"] })).data.total.calls).toBe(1);
    });
});

describe("--runs-per-tool", () => {
    test("a busy tool does not push out the runs of another", async () => {
        await row({ at: "2026-03-01T09:00:00Z", use: "titles", run: "quiet", app: "ask" });
        await row({ at: "2026-03-01T10:00:00Z", use: "script", run: "r1" });
        await row({ at: "2026-03-01T11:00:00Z", use: "script", run: "r2" });

        expect((await calls({ runs: "1" })).data.runs.map((r) => r.run)).toEqual(["r2"]);
        expect((await calls({ runs: "1", runsPerTool: true })).data.runs.map((r) => r.run)).toEqual(["r2", "quiet"]);
    });
});

describe("usage tag", () => {
    test("a core call writes what it was for into meta of its row", async () => {
        const model = new MockLanguageModelV4({
            doGenerate: async () => ({
                content: [{ type: "text", text: "hello" }],
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                    inputTokens: { total: 5, noCache: 5, cacheRead: undefined, cacheWrite: undefined },
                    outputTokens: { total: 2, text: 2, reasoning: undefined },
                },
                warnings: [],
            }),
        }) as unknown as LanguageModel;

        await coreChat({
            target: {
                model,
                label: "work/claude-sonnet",
                accountId: "acc_work",
                app: "clips",
                usageTag: { use: "titles", run: "r9", about: "It names the clips." },
            },
            prompt: "hi",
        });
        // A chat call fires its row without waiting for it.
        await Bun.sleep(20);

        const now = Date.now();
        const { events } = queryUsage({
            from: new Date(now - 60_000).toISOString(),
            to: new Date(now + 60_000).toISOString(),
        });
        expect(events.map((event) => event.meta)).toEqual([
            { use: "titles", run: "r9", about: "It names the clips.", ms: expect.any(Number) },
        ]);
    });

    test("a request that broke leaves a row with its reason, no token and no unknown price", async () => {
        const model = new MockLanguageModelV4({
            doGenerate: async () => {
                throw new Error("the line\nwent dead");
            },
        }) as unknown as LanguageModel;
        const target = { model, label: "work/claude-sonnet", accountId: "acc_work", app: "clips" };
        await expect(coreChat({ target, prompt: "hi" })).rejects.toThrow("went dead");
        await Bun.sleep(20);

        const { data } = await queryCalls(
            { since: "1h", runs: "5" },
            { accounts: async () => ACCOUNTS, now: new Date(Date.now() + 1000) }
        );
        expect(data.total).toMatchObject({ calls: 1, tokens: 0, costUsd: 0, unpriced: 0 });
        const now = Date.now();
        const { events } = queryUsage({
            from: new Date(now - 60_000).toISOString(),
            to: new Date(now + 60_000).toISOString(),
        });
        expect(events.map(({ meta }) => meta)).toEqual([
            { failed: "The call broke before an answer came.", ms: expect.any(Number) },
        ]);
    });

    test("the words of the error never reach the log, and the time is measured with no profiler", async () => {
        const model = new MockLanguageModelV4({
            doGenerate: async () => {
                await Bun.sleep(15);
                throw new APICallError({
                    message: "Rejected credential secret-value",
                    url: "https://example.com",
                    requestBodyValues: {},
                    statusCode: 401,
                    isRetryable: false,
                });
            },
        }) as unknown as LanguageModel;
        const target = { model, label: "work/claude-sonnet", accountId: "acc_work", app: "clips" };
        await expect(coreChat({ target, prompt: "hi" })).rejects.toThrow("secret-value");
        await Bun.sleep(20);

        const { events } = queryUsage({
            from: new Date(Date.now() - 60_000).toISOString(),
            to: new Date(Date.now() + 60_000).toISOString(),
        });
        expect(events.map(({ meta }) => meta?.failed)).toEqual(["The service refused the credential of the account."]);
        expect(SafeJSON.stringify(events)).not.toContain("secret-value");
        expect(Number(events[0]?.meta?.ms)).toBeGreaterThan(5);
    });
});

test("a refusal keeps its status and a service that was not reached says so, each with no word of the service", () => {
    const answered = (statusCode?: number) =>
        failureWords(
            new APICallError({
                message: "secret-value",
                url: "https://example.com",
                requestBodyValues: {},
                ...(statusCode === undefined ? {} : { statusCode }),
            })
        );

    expect([404, 503, 429, undefined].map(answered)).toEqual([
        "The service refused the request (404).",
        "The service had an error (503).",
        "The account reached a rate limit.",
        "The service was not reached.",
    ]);
});

describe("a structured stream that breaks", () => {
    test("leaves a row, also after it gave a part of the answer", async () => {
        const model = new MockLanguageModelV4({
            doStream: async () => ({
                stream: simulateReadableStream({
                    chunks: [
                        { type: "text-start", id: "1" },
                        { type: "text-delta", id: "1", delta: '{"title":"a' },
                        { type: "error", error: new Error("the line went dead") },
                    ],
                }),
            }),
        }) as unknown as LanguageModel;

        await expect(
            callLLMStructured({
                systemPrompt: "s",
                userPrompt: "u",
                schema: z.object({ title: z.string() }),
                onPartial: () => {},
                app: "clips",
                model: {
                    model: { id: "claude-sonnet", provider: "anthropic" },
                    account: { id: "acc_work", name: "work", provider: "anthropic-sub" },
                    plugin: { kind: "anthropic-sub" },
                    binding: { language: () => model },
                },
            } as never)
        ).rejects.toThrow();
        await Bun.sleep(20);

        const { events } = queryUsage({
            from: new Date(Date.now() - 60_000).toISOString(),
            to: new Date(Date.now() + 60_000).toISOString(),
        });
        expect(events.map(({ meta }) => meta?.failed)).toEqual(["The call broke before an answer came."]);
    });
});

describe("callRuns", () => {
    test("two providers with one account name are two runs, each with an id of its own", () => {
        const call = { at: "2026-03-01T10:00:00Z", app: "clips", accountId: "work", modelId: "m" };
        const runs = callRuns([
            { ...call, provider: "anthropic", inputTokens: 1, outputTokens: 1 },
            { ...call, provider: "xai", inputTokens: 1, outputTokens: 1 },
        ]);

        expect(runs).toHaveLength(2);
        expect(new Set(runs.map((run) => run.id)).size).toBe(2);
    });
});
