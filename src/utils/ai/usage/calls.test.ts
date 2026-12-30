import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import type { LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { AccountEntry } from "../config/schema";
import { coreChat } from "../core/call";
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
    at: string;
    use?: string;
    run?: string;
    accountId?: string;
    costUsd?: number;
}

async function row({ at, use, run, accountId = "acc_work", costUsd = 0.01 }: Row): Promise<void> {
    await recordUsage({
        at,
        app: "clips",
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
        expect(envelope.data.runs.map((r) => [r.run, r.tokens, r.accountNames])).toEqual([
            ["r2", 1314, ["work"]],
            ["r1", 2628, ["work"]],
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
        expect(events.map((event) => event.meta)).toEqual([{ use: "titles", run: "r9", about: "It names the clips." }]);
    });
});
