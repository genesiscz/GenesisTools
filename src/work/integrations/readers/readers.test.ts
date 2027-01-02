/** Where a model can read, over invented accounts: what is asked, and that nothing is sent when it may not be. */
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { costsMoney } from "@app/ai-proxy/lib/account-config";
import { resetAiProxyConfigStore } from "@app/ai-proxy/lib/config-store";
import { resetAiProxyStorage } from "@app/ai-proxy/lib/storage";
import { AiUseStopped } from "@genesiscz/utils/ai/consent/open";
import { ModelAccessError } from "@genesiscz/utils/ai/core/model-access";
import type { Evaluator } from "@genesiscz/utils/ai/evaluation/service";
import { METERED_REFUSED } from "@genesiscz/utils/ai/proxy/access";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import { VaultKeyDeniedError } from "@genesiscz/utils/security/keyring/app-gate";
import type { JudgeAsk } from "@genesiscz/utils/work/integrations/judge";
import { NoObjectGeneratedError } from "ai";
import { type AccountDeps, accountReader } from "./account";
import { type ReaderTable, readersOf } from "./index";
import { jevReader } from "./jev";
import { type ProxyDeps, proxyReader } from "./proxy";

const line = { place: "Alice", at: "2026-12-30T09:00:00.000Z", text: "send it" };
const ask: JudgeAsk = {
    integration: "teams",
    label: "Teams",
    does: "finds your tasks",
    startedBy: { kind: "page", page: "the hub" },
    reader: { by: "account" },
    lines: [line, line],
    task: "task",
    system: "system",
    prompt: "prompt",
    signal: AbortSignal.timeout(5000),
    another: () => true,
};
const reply = { lines: [{ ref: "m0", mine: true, title: "x", due: null, urgent: false, reply: false, waits: false }] };
const broken = async () => {
    throw new Error("overloaded");
};
const noKey = async () => {
    throw new Error("the call broke", { cause: new VaultKeyDeniedError("work", "no answer within 169 s") });
};
/** A wait, and no word about the way around the window. */
const WAITS_FOR_KEY = {
    ok: false as const,
    stop: "waits" as const,
    asked: true as const,
    reason: "The model waits: you did not let Work open the vault with the keys of your AI accounts. It asks again in a day.",
    fix: {
        command: expect.stringContaining("work intake-run --integration teams --force"),
        sentence: expect.any(String),
    },
};

let sent: unknown[];

beforeEach(() => {
    sent = [];
    // The time of a signal starts when it is made, so each test has its own.
    ask.signal = AbortSignal.timeout(5000);
});

describe("an account of the owner", () => {
    let uses: Parameters<AccountDeps["openUse"]>[0][];
    let targets: Parameters<AccountDeps["target"]>[0][];

    beforeEach(() => {
        uses = [];
        targets = [];
    });

    /** "work" is a subscription, "metered" costs money for each call. */
    function reader(extra: { use?: () => Promise<never>; call?: () => Promise<never> } = {}) {
        const deps = {
            openUse: async (use: Parameters<AccountDeps["openUse"]>[0]) => {
                uses.push(use);
                await extra.use?.();
                return { call: (work: (model: string, tag: string) => unknown) => work("bound", "tag") };
            },
            call: async (options: unknown) => {
                sent.push(options);
                await extra.call?.();
                return { object: reply };
            },
            target: async (options: Parameters<AccountDeps["target"]>[0]) => {
                targets.push(options);

                if (options.account === "metered" && options.access !== "all") {
                    throw new ModelAccessError("not-subscription", "metered is not a subscription");
                }

                const plan = options.account !== "metered";
                return {
                    account: { id: options.account, billing: { mode: plan ? "subscription" : "metered" } },
                    model: { id: options.model ?? "small" },
                    plugin: {
                        id: plan ? "anthropic-sub" : "acme",
                        kind: plan ? "subscription" : "cloud",
                        capabilities: new Set(["chat"]),
                        bind: async () => ({ bound: options.account }),
                    },
                };
            },
            accounts: async () => [
                { id: "work", name: "Work", provider: "anthropic-sub" },
                { id: "metered", name: "Metered", provider: "acme" },
            ],
        };
        return accountReader(deps as unknown as AccountDeps);
    }

    test("a request that goes on to the next account counts too, and none is sent over the limit of the day", async () => {
        const twoAccounts = {
            openUse: async () => ({
                call: async (work: (model: string, tag: string) => Promise<unknown>) => {
                    await work("first", "tag").catch(() => null);
                    return work("second", "tag");
                },
            }),
            call: async ({ model }: { model: string }) => {
                sent.push(model);

                if (model === "first") {
                    throw new Error("429");
                }

                return { object: reply };
            },
        } as unknown as AccountDeps;
        const counted: string[] = [];
        const another = (left: boolean) => () => {
            counted.push("one more");
            return left;
        };
        expect(await accountReader(twoAccounts).ask({ by: "account" }, { ...ask, another: another(true) })).toEqual({
            ok: true,
            reply,
        });
        expect([sent, counted]).toEqual([["first", "second"], ["one more"]]);

        const over = await accountReader(twoAccounts).ask({ by: "account" }, { ...ask, another: another(false) });
        expect(over).toMatchObject({ stop: "waits", sent: true, reason: expect.stringContaining("tomorrow") });
        expect(sent).toEqual(["first", "second", "first"]);
    });

    test("with none named it asks once for each integration, as work in the background, and says what it reads", async () => {
        expect(await reader().ask({ by: "account" }, ask)).toEqual({ ok: true, reply });
        await reader().ask({ by: "account" }, { ...ask, integration: "mail", label: "Mail" });
        expect(uses[0]).toMatchObject({
            wait: false,
            purpose: "It finds your tasks, and files them in triage.",
            startedBy: { kind: "page", page: "the hub" },
            sends: { sources: [{ count: 2, one: "line of Teams", many: "lines of Teams" }] },
        });
        expect(uses.map(({ use }) => use.use)).toEqual(["read-teams", "read-mail"]);
        // Only subscriptions are offered.
        expect(uses[0].use.offers.every(({ provider }) => provider.endsWith("-sub"))).toBe(true);
        expect(sent[0]).toMatchObject({ model: "bound", usageTag: "tag", app: "work-intake" });
    });

    test("a named account's read carries the tag of its integration, with a run of its own", async () => {
        const named = { by: "account", account: "work" } as const;
        await reader().ask(named, ask);
        await reader().ask(named, ask);
        const tag = {
            use: "read-teams",
            about: "It finds your tasks, and files them in triage.",
            startedBy: "You, in the hub",
            reads: "2 lines of Teams",
        };
        expect(sent).toMatchObject([{ usageTag: tag }, { usageTag: tag }]);
        const runs = (sent as { usageTag: { run: string } }[]).map(({ usageTag }) => usageTag.run);
        expect(new Set(runs).size).toBe(2);
    });

    test("a wait that follows a request says that it went out", async () => {
        const limit = async () => {
            throw new AiUseStopped("limit", "Each account is at its limit.");
        };
        expect(await reader({ call: limit }).ask({ by: "account" }, ask)).toMatchObject({ stop: "waits", sent: true });
        const before = await reader({ use: limit }).ask({ by: "account" }, ask);
        expect(before).toMatchObject({ stop: "waits" });
        expect(before).not.toHaveProperty("sent");
    });

    test("no yes is a wait and sends nothing", async () => {
        const waits = await reader({
            use: async () => {
                throw new AiUseStopped("waiting", "The question is not answered yet.");
            },
        }).ask({ by: "account" }, ask);
        expect(waits).toMatchObject({ stop: "waits", reason: "The model waits: The question is not answered yet." });
        expect(sent).toEqual([]);
    });

    test("a named one that costs money is refused before anything is sent, unless he chose it as a paid one", async () => {
        const metered = { by: "account", account: "metered" } as const;
        expect(await reader().problem(metered)).toContain("costs money for each call");
        expect(await reader().ask(metered, ask)).toMatchObject({
            stop: "waits",
            reason: expect.stringContaining("costs money for each call"),
        });
        expect(sent).toEqual([]);
        expect(targets.every(({ access }) => access === "subscriptions")).toBe(true);

        expect(await reader().problem({ ...metered, paid: true })).toBeNull();
        expect(await reader().ask({ ...metered, paid: true }, ask)).toEqual({ ok: true, reply });
        expect(sent).toMatchObject([{ model: { binding: { bound: "metered" } } }]);
        // A named account needs no question: naming it was the answer.
        expect(uses).toEqual([]);
    });

    test("the key of the vault that nobody gave is a wait for him, and no broken call", async () => {
        expect(await reader({ call: noKey }).ask({ by: "account" }, ask)).toEqual(WAITS_FOR_KEY);
        const named = { by: "account", account: "work" } as const;
        expect(await reader({ call: noKey }).ask(named, ask)).toEqual(WAITS_FOR_KEY);
        expect(await jevReader(noKey).ask({ by: "jev", paid: true }, ask)).toEqual(WAITS_FOR_KEY);
    });

    test("a broken call and an unreadable answer are told apart, and the reason quotes no chat", async () => {
        expect(await reader({ call: broken }).ask({ by: "account" }, ask)).toMatchObject({
            stop: "failed",
            reason: "The model did not answer. The call broke before an answer came.",
        });
        const odd = async () => {
            throw new NoObjectGeneratedError({
                message: "no object: Petra said a secret",
                response: { id: "1", timestamp: new Date(), modelId: "m" },
                usage: {} as never,
                finishReason: "stop",
            });
        };
        const unreadable = await reader({ call: odd }).ask({ by: "account" }, ask);
        expect(unreadable).toMatchObject({ stop: "unreadable" });
        expect(unreadable.ok ? "" : unreadable.reason).not.toContain("secret");
    });

    test("the choices say which one costs money, and only that one carries paid", async () => {
        const options = await reader().options();
        expect(options.map(({ title, costs, reader: chosen }) => [title, costs, "paid" in chosen])).toEqual([
            ["Ask me which subscription", "plan", false],
            [expect.stringContaining("Work, "), "plan", false],
            ["Metered, small", "money", true],
        ]);
    });
});

describe("the ai-proxy", () => {
    const reader = (extra: Partial<ProxyDeps> = {}) =>
        proxyReader({
            route: async (model) => ({ billed: model.startsWith("metered/") }),
            models: async () => [
                { id: "plan/small", billed: false },
                { id: "metered/small", billed: true },
            ],
            chat: async (options) => {
                sent.push(options);
                return reply;
            },
            up: async () => true,
            ...extra,
        });
    const small = { by: "proxy", model: "plan/small" } as const;
    const metered = { by: "proxy", model: "metered/small" } as const;

    test("reads by a route that ends at a subscription; one at an API key only when he chose it as paid", async () => {
        expect(await reader().ask(small, ask)).toEqual({ ok: true, reply });
        expect(sent).toMatchObject([{ model: "plan/small", paid: false, system: "system", prompt: "prompt" }]);

        expect(await reader().problem(metered)).toContain("costs money");
        expect(await reader().ask(metered, ask)).toMatchObject({ stop: "waits" });
        expect(sent).toHaveLength(1);
        expect(await reader().ask({ ...metered, paid: true }, ask)).toEqual({ ok: true, reply });
        expect(sent[1]).toMatchObject({ model: "metered/small", paid: true });
        // The account changed after the look at it, so the proxy refused.
        const changed = async () => {
            throw new Error(`POST /chat/completions 403: {"error":{"code":"${METERED_REFUSED}"}}`);
        };
        expect(await reader({ chat: changed }).ask(small, ask)).toMatchObject({
            stop: "waits",
            reason: expect.stringContaining("costs money"),
        });
        expect((await reader().options()).map(({ costs }) => costs)).toEqual(["plan", "money"]);
    });

    test("the route comes from the config as it is now, so an account that costs money by now is seen", async () => {
        const home = makeTempDir("work-reader-proxy");
        const dir = join(home, ".genesis-tools", "ai-proxy");
        mkdirSync(dir, { recursive: true });
        const pays = (provider: string) =>
            writeFileSync(
                join(dir, "config.json"),
                SafeJSON.stringify({ accounts: [{ name: "work", provider, providerSlug: "grok", enabled: true }] })
            );
        const previous = env.get("GENESIS_TOOLS_HOME");
        env.testing.set("GENESIS_TOOLS_HOME", home);
        resetAiProxyStorage();
        resetAiProxyConfigStore();

        try {
            const live = proxyReader();
            const choice = { by: "proxy", model: "work/grok/grok-4.5" } as const;
            pays("grok-subscription");
            expect(await live.problem(choice)).toBeNull();
            pays("xai-api-key");
            expect(await live.problem(choice)).toContain("costs money");
        } finally {
            if (previous === undefined) {
                env.testing.unset("GENESIS_TOOLS_HOME");
            } else {
                env.testing.set("GENESIS_TOOLS_HOME", previous);
            }

            resetAiProxyStorage();
            resetAiProxyConfigStore();
        }
    });

    test("an account whose provider nobody knows costs money until he says so", () => {
        expect(costsMoney({ source: "unknown", billed: false })).toBe(true);
        expect(costsMoney({ source: "subscription", billed: false })).toBe(false);
        expect(costsMoney({ source: "subscription", billed: true })).toBe(true);
    });

    test("a proxy that does not run, an unknown model, a broken call and an odd answer each say what is wrong", async () => {
        expect(await reader({ up: async () => false }).ask(small, ask)).toMatchObject({
            stop: "waits",
            fix: { command: expect.stringContaining("ai-proxy up") },
        });
        const unknown = async () => {
            throw new Error("no account serves plan/small");
        };
        expect(await reader({ route: unknown }).problem(small)).toBe("no account serves plan/small");
        expect(await reader({ chat: broken }).ask(small, ask)).toMatchObject({ stop: "failed" });
        expect(await reader({ chat: async () => ({ tasks: [] }) }).ask(small, ask)).toMatchObject({
            stop: "unreadable",
        });
    });
});

describe("Jev", () => {
    const reader = (answers: Record<string, number>) =>
        jevReader(async () => {
            const evaluate = async (options: unknown) => {
                sent.push(options);
                return {
                    answers: Object.fromEntries(
                        Object.entries(answers).map(([id, probability]) => [id, { type: "boolean", probability }])
                    ),
                };
            };
            return evaluate as unknown as Evaluator;
        });
    const jev = { by: "jev", paid: true } as const;

    test("says yes only when it is sure, writes no title, and a row that it left out stays unanswered", async () => {
        const got = await reader({ "m0 mine": 0.9, "m0 urgent": 0.2 }).ask(jev, ask);
        expect(got).toEqual({
            ok: true,
            reply: {
                lines: [{ ref: "m0", mine: true, urgent: false, title: null, due: null, reply: false, waits: false }],
            },
        });
        const unsure = await reader({ "m0 mine": 0.6, "m1 mine": 0.1 }).ask(jev, ask);
        expect(unsure.ok && unsure.reply.lines.map(({ mine }) => mine)).toEqual([false, false]);
        expect(sent[0]).toMatchObject({ input: { state: { task: "task", rows: [{ ref: "m0" }, { ref: "m1" }] } } });
    });
});

test("the choices of all places stand together, and a place that breaks takes no other one away", async () => {
    const kind = (options: () => Promise<never[]>) => ({ problem: async () => null, ask: broken, options });
    const jev = jevReader();
    const table = { account: kind(broken), proxy: kind(async () => []), jev } as unknown as ReaderTable;
    const { options, problem, call } = readersOf(table);
    expect((await options()).map(({ title }) => title)).toEqual(["No model", "Jev"]);
    expect(await problem({ by: "off" })).toBeNull();
    await expect(call({ ...ask, reader: { by: "account" } })).rejects.toThrow("overloaded");
});
