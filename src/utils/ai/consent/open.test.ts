import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import type { ResolvedBinding, ResolvedTarget } from "@genesiscz/utils/ai/core/types";
import type { AccountUsageSnapshot } from "@genesiscz/utils/ai/providers/account-features";
import { recordUsage } from "@genesiscz/utils/ai/usage";
import type { UsageTag } from "@genesiscz/utils/ai/usage/types";
import { writeSnapshotsCache } from "@genesiscz/utils/ai/usage-poll/legacy-cache";
import { gatesAuditPath } from "@genesiscz/utils/audit/gates";
import * as person from "@genesiscz/utils/cli/person";
import { env } from "@genesiscz/utils/env";
import { createRequestJournal } from "@genesiscz/utils/genesis-tools/areas/person/journal";
import { requestPlainText } from "@genesiscz/utils/genesis-tools/areas/person/request";
import { SafeJSON } from "@genesiscz/utils/json";
import type { NotificationEvent } from "@genesiscz/utils/notifications/types";
import { APICallError } from "ai";
import { clockTime, consentNotice } from "./notice";
import { type AiUseDeps, AiUseStopped, openAiUse } from "./open";
import { removeSendsFile, sendsFolder, sendsKeyOf, sweepSendsFiles, writeSendsFile } from "./sends-file";
import { startedHere } from "./started-here";
import { consentPath, readConsent, saveAnswer, saveOpen, setPool, takeBack } from "./store";
import type { AiUse, Asker, ConsentAsk, ConsentRequest, ModelChoice, StartedBy } from "./types";

let home: string;
beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "gt-ai-open-"));
    env.testing.set("GENESIS_TOOLS_HOME", home);
});
afterEach(() => env.testing.unset("GENESIS_TOOLS_HOME"));

const use: AiUse = {
    tool: "clips",
    toolTitle: "Clips",
    use: "script",
    title: "Write and check a script",
    covers: "scripts of your videos",
    notCovered: [],
    offers: [
        { provider: "anthropic-sub", model: "sonnet", modelTitle: "Claude Sonnet 5.6, low effort" },
        { provider: "anthropic", model: "sonnet", modelTitle: "Claude Sonnet 5.6, low effort" },
    ],
};

const entry = (name: string, provider = "anthropic-sub"): AccountEntry =>
    ({
        id: `acc_${name}`,
        name,
        provider,
        enabled: true,
        billing: { mode: provider === "anthropic" ? "metered" : "subscription" },
    }) as AccountEntry;

interface World {
    deps: AiUseDeps;
    log: string[];
    asked: { request: ConsentRequest; asker: Asker }[];
    notices: NotificationEvent[];
    journal: ReturnType<typeof createRequestJournal>;
    /** What the next question answers. Absent leaves it open. */
    answers: { status: "done" | "declined"; picked?: string[]; chosen?: Record<string, string>; remember?: string }[];
    accounts: AccountEntry[];
    /** What the model catalog offers beside the models of the use. */
    catalog: ModelChoice[];
    now: Date;
    limits: AccountUsageSnapshot[];
}

function world(accounts: AccountEntry[] = [entry("work"), entry("personal")]): World {
    const journal = createRequestJournal({ dir: join(home, "requests") });
    const state: World = {
        log: [],
        asked: [],
        notices: [],
        journal,
        answers: [],
        accounts,
        catalog: [],
        now: new Date(),
        limits: [],
        deps: undefined as never,
    };
    state.deps = {
        accounts: async () => state.accounts,
        target: async (account, model) =>
            ({
                account,
                model: { id: model },
                via: "test",
                plugin: {
                    id: account.provider,
                    kind: account.provider === "anthropic" ? "api-key" : "subscription",
                    bind: async () => {
                        // Written before the guard: an attempt before the yes shows also when its error is handled.
                        state.log.push(`bind ${account.name}`);
                        const saved = readConsent().tools.clips?.uses.script?.yes;
                        if (!saved?.accounts.includes(account.id)) {
                            throw new Error("bound before a yes");
                        }

                        return { dispose: () => undefined };
                    },
                },
            }) as unknown as ResolvedTarget,
        lastKnown: async () => state.limits,
        snapshots: async (wanted) => {
            const saved = readConsent().tools.clips?.uses.script?.yes;
            if (!wanted.every((account) => saved?.accounts.includes(account.id))) {
                state.log.push("fresh read before a yes");
                throw new Error("fresh read before a yes");
            }

            state.log.push(`fresh ${wanted.map((account) => account.name).join(",")}`);
            return state.limits;
        },
        ask: async (request, asker) => {
            state.log.push("ask");
            state.asked.push({ request, asker });
            await journal.postOnce({ input: consentNotice(request, state.now) });
            const answer = state.answers.shift();
            return answer
                ? { id: request.id, reason: null, via: "app-window", ...answer }
                : { id: request.id, status: "pending", reason: null };
        },
        journal: () => journal,
        otherModels: () => state.catalog,
        notify: async (event) => {
            state.notices.push(event);
        },
        now: () => state.now,
    };
    return state;
}

const STARTED: Record<Asker, StartedBy> = {
    person: { kind: "command", command: "tools clips script" },
    agent: { kind: "agent", harness: "claude", session: null, title: null, command: "tools clips script" },
    background: { kind: "schedule", task: "clips-prepare", every: "30 minutes" },
};

const asking = (asker: Asker, extra: Partial<ConsentAsk> = {}): ConsentAsk => ({
    use,
    purpose: "It writes a script.",
    startedBy: STARTED[asker],
    sends: { sources: [{ count: 1, one: "video", many: "videos" }], text: "The whole text." },
    counted: 26_000,
    ...extra,
});

/** A "just this once" that answers a question of `asking`, which its run did not wait for. */
async function saveOnce(accounts: string[], capUsd: number | null = null): Promise<void> {
    await saveOpen(use, "asked-before", sendsKeyOf(asking("person")));
    await saveAnswer(use, { yes: { accounts, howLong: "once", capUsd, via: "dialog" } }, "asked-before");
}

/** What the shared core does for a call: one row in the log with the run's tag. */
async function spend(resolved: ResolvedBinding, tag: UsageTag, costUsd = 0.01): Promise<string> {
    await recordUsage({
        app: "clips",
        accountId: resolved.account.id,
        provider: resolved.account.provider,
        modelId: resolved.model.id,
        inputTokens: 36,
        outputTokens: 2_910,
        costUsd,
        meta: { ...tag, cacheWriteTokens: 10_124 },
    });
    return resolved.account.name;
}

const limited = () =>
    new APICallError({ message: "limit", url: "https://api.anthropic.com", requestBodyValues: {}, statusCode: 429 });

async function stopOf(work: Promise<unknown>): Promise<AiUseStopped> {
    try {
        await work;
    } catch (error) {
        expect(error).toBeInstanceOf(AiUseStopped);
        return error as AiUseStopped;
    }

    throw new Error("the run did not stop");
}

describe("asking before the first bind", () => {
    test("a person is asked, and only the yes binds", async () => {
        const w = world();
        w.answers.push({ status: "done", picked: ["acc_work"], remember: "1h" });
        const session = await openAiUse(asking("person", { prefer: ["acc_work"] }), { deps: w.deps });
        expect(w.log).toEqual(["ask"]);
        expect(await session.call((resolved, tag) => spend(resolved, tag))).toBe("work");
        expect(w.log).toEqual(["ask", "bind work"]);
        expect(session.account()).toEqual({ id: "acc_work", name: "work" });

        const audit = readFileSync(gatesAuditPath(), "utf8");
        expect(audit).toContain('"event":"allowed"');
        expect(audit).toContain('"accounts":["acc_work"]');
        expect(audit).not.toContain("It writes");

        const second = await openAiUse(asking("background"), { deps: w.deps });
        await second.call((resolved, tag) => spend(resolved, tag));
        expect(w.asked).toHaveLength(1);
    });

    test("an agent does not wait, does not ask twice and finds the late yes", async () => {
        const w = world();
        expect((await stopOf(openAiUse(asking("agent"), { deps: w.deps }))).code).toBe("waiting");
        expect((await stopOf(openAiUse(asking("agent"), { deps: w.deps }))).code).toBe("waiting");
        expect(w.asked.map((a) => a.asker)).toEqual(["agent"]);
        await w.journal.settle(w.asked[0].request.id, "done", null, {
            via: "app-window",
            picked: ["acc_personal"],
            remember: "1h",
        });
        const session = await openAiUse(asking("agent"), { deps: w.deps });
        expect(await session.call((resolved, tag) => spend(resolved, tag))).toBe("personal");
        expect(w.asked).toHaveLength(1);
    });

    const lateOnce = (w: World, question: number) =>
        w.journal.settle(w.asked[question].request.id, "done", null, {
            via: "app-window",
            picked: ["acc_work"],
            remember: "once",
        });
    const text = (words: string | { later: string }) => ({ sends: { sources: [], text: words } });

    test("a late 'just this once' goes only to a run that sends the text it was given for", async () => {
        const w = world();
        const run = (words: string) => openAiUse(asking("agent", text(words)), { deps: w.deps });
        await stopOf(run("Text A."));
        await lateOnce(w, 0);

        expect((await stopOf(run("Text B."))).code).toBe("waiting");
        expect((await stopOf(run("Text B."))).code).toBe("waiting");
        expect(w.asked.map((asked) => asked.request.why.kind)).toEqual(["first", "first"]);
        expect(w.log).toEqual(["ask", "ask"]);

        const session = await run("Text A.");
        expect(await session.call((resolved, tag) => spend(resolved, tag))).toBe("work");
        expect(readFileSync(consentPath(), "utf8")).not.toContain("Text A.");
    });

    test("a question without a text yet is told apart by the case at hand", async () => {
        const w = world();
        const later = text({ later: "The text is written when the video is read." });
        const run = (purpose: string) => openAiUse(asking("agent", { ...later, purpose }), { deps: w.deps });
        await stopOf(run("It measures the first video."));
        await lateOnce(w, 0);
        expect((await stopOf(run("It measures the second video."))).code).toBe("waiting");
        await run("It measures the first video.");
        expect(w.asked).toHaveLength(2);
    });

    test("a 'just this once' that an older program saved without its text is asked again", async () => {
        const w = world();
        await saveAnswer(use, { yes: { accounts: ["acc_work"], howLong: "once", capUsd: null, via: "dialog" } });
        expect((await stopOf(openAiUse(asking("agent"), { deps: w.deps }))).code).toBe("waiting");
        expect(w.log).toEqual(["ask"]);
    });

    test("a late yes with a length is for every text", async () => {
        const w = world();
        await stopOf(openAiUse(asking("agent", text("Text A.")), { deps: w.deps }));
        await w.journal.settle(w.asked[0].request.id, "done", null, {
            via: "app-window",
            picked: ["acc_work"],
            remember: "7d",
        });
        await openAiUse(asking("agent", text("Text B.")), { deps: w.deps });
        expect(w.asked).toHaveLength(1);
    });

    const twoModels: AiUse = {
        ...use,
        offers: [
            { provider: "anthropic-sub", model: "sonnet", modelTitle: "Claude Sonnet 5.6" },
            { provider: "anthropic-sub", model: "opus", modelTitle: "Claude Opus 5.5" },
        ],
    };

    test("the model picked for an account is saved with it and is the one the work calls", async () => {
        const w = world();
        w.answers.push({
            status: "done",
            picked: ["acc_work"],
            chosen: { acc_work: "opus" },
            remember: "1h",
        });
        const session = await openAiUse(asking("person", { use: twoModels }), { deps: w.deps });
        expect(w.asked[0].request.accounts[0].models.map((model) => model.id)).toEqual(["sonnet", "opus"]);
        expect(await session.call(async (resolved) => resolved.model.id)).toBe("opus");
        expect(readConsent().tools.clips.uses.script.yes?.models).toEqual({ acc_work: "opus" });
    });

    /** One account whose week of each named model is used up, until so many hours from now. */
    const modelsFull = (w: World, full: Record<string, number>): AccountUsageSnapshot => ({
        accountId: "acc_work",
        accountName: "work",
        provider: "anthropic-sub",
        fetchedAt: w.now.toISOString(),
        limits: Object.entries(full).map(([model, hours]) => ({
            key: `week_${model}`,
            label: model,
            kind: "weekly" as const,
            scopeModel: model,
            percentUsed: 100,
            resetsAt: new Date(w.now.getTime() + hours * 3_600_000).toISOString(),
        })),
    });
    const atLimit = (w: World, title: string, hours: number) =>
        `${title}, at its limit until ${clockTime(new Date(w.now.getTime() + hours * 3_600_000).toISOString(), w.now)}`;

    test("a full default model gives way: the free one is shown first and a yes without a pick takes it", async () => {
        const w = world([entry("work")]);
        w.limits = [modelsFull(w, { sonnet: 2 })];
        w.answers.push({ status: "done", picked: ["acc_work"], remember: "1h" });
        const session = await openAiUse(asking("person", { use: twoModels }), { deps: w.deps });
        const [account] = w.asked[0].request.accounts;
        expect(account.stopped).toBeNull();
        expect(account.room).not.toContain("Sonnet");
        expect(account.models).toEqual([
            { id: "opus", title: "Claude Opus 5.5" },
            { id: "sonnet", title: atLimit(w, "Claude Sonnet 5.6, recommended", 2) },
        ]);
        expect(await session.call(async (resolved) => resolved.model.id)).toBe("opus");
        expect(readConsent().tools.clips.uses.script.yes?.models).toEqual({ acc_work: "opus" });
    });

    test("an account with all its models full is at its limit until the first of them is free", async () => {
        const w = world([entry("work")]);
        w.limits = [modelsFull(w, { sonnet: 5, opus: 2 })];
        await stopOf(openAiUse(asking("person", { use: twoModels }), { deps: w.deps }));
        const [account] = w.asked[0].request.accounts;
        expect(account.stopped).toMatchObject({ why: "limit", until: w.limits[0].limits[1].resetsAt });
        expect(account.models).toEqual([
            { id: "opus", title: atLimit(w, "Claude Opus 5.5", 2) },
            { id: "sonnet", title: atLimit(w, "Claude Sonnet 5.6, recommended", 5) },
        ]);
    });

    test("an account with one model says its limit in the row, never in the model's name", async () => {
        const w = world([entry("work")]);
        w.limits = [modelsFull(w, { sonnet: 2 })];
        await stopOf(openAiUse(asking("person"), { deps: w.deps }));
        const [account] = w.asked[0].request.accounts;
        expect(account.stopped).toMatchObject({ why: "limit" });
        expect(account.models).toEqual([{ id: "sonnet", title: "Claude Sonnet 5.6, low effort" }]);
    });

    test("a model nobody offers, and a yes from before the menus, use today's choice", async () => {
        const w = world();
        w.answers.push({ status: "done", picked: ["acc_work"], chosen: { acc_work: "other" }, remember: "1h" });
        const asked = await openAiUse(asking("person", { use: twoModels }), { deps: w.deps });
        expect(await asked.call(async (resolved) => resolved.model.id)).toBe("sonnet");

        await takeBack("clips");
        await saveAnswer(use, { yes: { accounts: ["acc_work"], howLong: "today", capUsd: null, via: "dialog" } });
        const old = await openAiUse(asking("person", { use: twoModels }), { deps: w.deps });
        expect(await old.call(async (resolved) => resolved.model.id)).toBe("sonnet");
    });

    test("the background posts its question and stops", async () => {
        const w = world();
        expect((await stopOf(openAiUse(asking("background"), { deps: w.deps }))).code).toBe("waiting");
        expect(w.asked[0].asker).toBe("background");
        expect(w.log).toEqual(["ask"]);
    });

    test("a not now holds for an agent until midnight, and the person's next press asks again", async () => {
        const w = world();
        w.answers.push({ status: "declined" });
        expect((await stopOf(openAiUse(asking("person"), { deps: w.deps }))).code).toBe("refused");
        expect((await stopOf(openAiUse(asking("agent"), { deps: w.deps }))).code).toBe("refused");
        expect(w.asked).toHaveLength(1);
        w.answers.push({ status: "done", remember: "once" });
        await openAiUse(asking("person"), { deps: w.deps });
        expect(w.asked).toHaveLength(2);
    });

    test("an answer without 'how long' is a once, for one run", async () => {
        const w = world();
        w.answers.push({ status: "done" });
        const session = await openAiUse(asking("person"), { deps: w.deps });
        await session.call((resolved, tag) => spend(resolved, tag));
        await session.call((resolved, tag) => spend(resolved, tag));
        expect(readConsent().tools.clips.uses.script.yes).toMatchObject({ howLong: "once", accounts: ["acc_work"] });
        await openAiUse(asking("background"), { deps: w.deps }).catch(() => undefined);
        expect(w.asked).toHaveLength(2);
    });
});

describe("before the answer only what is written on this Mac", () => {
    const reading = (name: string, percentUsed: number, resetsAt: string, fetchedAt: Date) => ({
        provider: "anthropic-sub",
        accountId: `acc_${name}`,
        accountName: name,
        fetchedAt: fetchedAt.toISOString(),
        limits: [{ key: "five_hour", label: "5h", kind: "session" as const, percentUsed, resetsAt }],
    });

    test("no bind, no token, no provider, and the last known limits say their age", async () => {
        const w = world([entry("work"), entry("personal"), entry("spare")]);
        const later = new Date(w.now.getTime() + 3_600_000).toISOString();
        const over = new Date(w.now.getTime() - 60_000).toISOString();
        await writeSnapshotsCache(
            {
                "anthropic-sub": {
                    alias: "claude",
                    displayName: "Claude",
                    prominent: [],
                    accounts: [
                        reading("work", 34, later, new Date(w.now.getTime() - 3 * 3_600_000)),
                        reading("personal", 100, over, new Date(w.now.getTime() - 3 * 3_600_000)),
                    ],
                },
            },
            w.now
        );
        // The real read of what is written here, not the invented one.
        const { lastKnown: _invented, ...deps } = w.deps;
        const network = spyOn(globalThis, "fetch").mockImplementation((() => {
            w.log.push("network");
            throw new Error("network before a yes");
        }) as unknown as typeof fetch);
        const config = spyOn(AiConfigStore, "load").mockImplementation(async () => {
            w.log.push("config for a poll");
            throw new Error("a poll before a yes");
        });

        try {
            await stopOf(openAiUse(asking("agent"), { deps }));
        } finally {
            network.mockRestore();
            config.mockRestore();
        }

        expect(w.log).toEqual(["ask"]);
        const rooms = Object.fromEntries(w.asked[0].request.accounts.map((a) => [a.name, [a.room, a.stopped]]));
        expect(rooms).toEqual({
            work: ["5 h 34% used, read 3 h ago", null],
            // Its window started anew since the reading, so it is not held against the account.
            personal: ["Its limits are not known yet", null],
            spare: ["Its limits are not known yet", null],
        });
        expect(w.asked[0].request.ticked).toEqual(["acc_work"]);
    });

    test("after a stop only an account of the yes is read fresh", async () => {
        const w = world();
        await saveAnswer(use, { yes: { accounts: ["acc_work"], howLong: "today", capUsd: null, via: "dialog" } });
        w.answers.push({ status: "declined" });
        const session = await openAiUse(asking("person"), { deps: w.deps });
        await stopOf(
            session.call(async () => {
                throw limited();
            })
        );
        expect(w.log).toEqual(["bind work", "fresh work", "ask"]);
    });
});

describe("an account that is named for the run", () => {
    const yesFor = (accounts: string[]) =>
        saveAnswer(use, { yes: { accounts, howLong: "today", capUsd: null, via: "dialog" } });

    test("is used first when the yes covers it", async () => {
        const w = world();
        await yesFor(["acc_work", "acc_personal"]);
        const session = await openAiUse(asking("person", { prefer: ["acc_personal"] }), { deps: w.deps });
        expect(session.account()?.name).toBe("personal");
        expect(await session.call((resolved, tag) => spend(resolved, tag))).toBe("personal");
        expect(w.asked).toHaveLength(0);
    });

    test("comes ticked first in the dialog when the yes does not cover it", async () => {
        const w = world();
        await yesFor(["acc_work"]);
        w.answers.push({ status: "done", picked: ["acc_personal", "acc_work"], remember: "1h" });
        const session = await openAiUse(asking("person", { prefer: ["acc_personal"] }), { deps: w.deps });
        expect(w.asked[0].request.why).toEqual({ kind: "other-account" });
        expect(w.asked[0].request.ticked[0]).toBe("acc_personal");
        expect(await session.call((resolved, tag) => spend(resolved, tag))).toBe("personal");
    });

    test("is asked for when the question still open did not offer it ticked", async () => {
        const w = world();
        await stopOf(openAiUse(asking("agent"), { deps: w.deps }));
        w.answers.push({ status: "done", picked: ["acc_personal"], remember: "1h" });
        const session = await openAiUse(asking("person", { prefer: ["acc_personal"] }), {
            deps: w.deps,
            onWait: () => {
                void w.journal.settle(w.asked[0].request.id, "done", null, {
                    via: "app-window",
                    picked: ["acc_work"],
                    remember: "1h",
                });
            },
        });
        expect(w.asked.map((a) => a.request.why.kind)).toEqual(["first", "other-account"]);
        expect(w.asked[1].request.ticked[0]).toBe("acc_personal");
        expect(await session.call((resolved, tag) => spend(resolved, tag))).toBe("personal");
    });
});

describe("accounts that cannot work", () => {
    const HOUR = 3_600_000;
    /** Old good numbers, with whatever the provider said since. */
    const reading = (
        w: World,
        name: string,
        used: { session: number; week: number },
        extra: Partial<AccountUsageSnapshot> = {},
        age = 0
    ): AccountUsageSnapshot => ({
        provider: "anthropic-sub",
        accountId: `acc_${name}`,
        accountName: name,
        fetchedAt: new Date(w.now.getTime() - age).toISOString(),
        limits: [
            {
                key: "five_hour",
                label: "5h",
                kind: "session",
                percentUsed: used.session,
                resetsAt: new Date(w.now.getTime() + 2 * HOUR).toISOString(),
            },
            {
                key: "seven_day",
                label: "Weekly",
                kind: "weekly",
                percentUsed: used.week,
                resetsAt: new Date(w.now.getTime() + 50 * HOUR).toISOString(),
            },
        ],
        ...extra,
    });
    const free = { plan: { name: "claude_free", status: "canceled" } };
    const staleSince = (reason: string) => ({
        stale: { lastSuccessAt: new Date(Date.now() - 48 * HOUR).toISOString(), reason },
    });
    const orgGone = staleSince(
        'Quota headers 403: {"error":"OAuth authentication is not allowed for this organization"}'
    );
    const loginGone = staleSince("Usage API 401: invalid_grant");
    const stoppedOf = (request: ConsentRequest) => request.accounts.map((a) => [a.name, a.stopped?.why ?? null]);

    test("free ones by their room, then the limit ones by their end, then the dead ones", async () => {
        const names = ["lapsed", "lost", "late", "soon", "tight", "roomy", "gone"];
        const w = world(names.map((name) => entry(name)));
        const full = (hours: number) => ({
            limits: [
                {
                    key: "seven_day",
                    label: "Weekly",
                    kind: "weekly" as const,
                    percentUsed: 100,
                    resetsAt: new Date(w.now.getTime() + hours * HOUR).toISOString(),
                },
            ],
        });
        w.limits = [
            reading(w, "lapsed", { session: 0, week: 1 }, free),
            reading(w, "lost", { session: 0, week: 1 }, loginGone),
            reading(w, "late", { session: 0, week: 100 }, full(90)),
            reading(w, "soon", { session: 0, week: 100 }, full(5)),
            reading(w, "tight", { session: 60, week: 40 }, {}, 3 * HOUR),
            reading(w, "roomy", { session: 26, week: 3 }, {}, HOUR - 60_000),
            reading(w, "gone", { session: 0, week: 2 }, orgGone),
        ];
        await stopOf(openAiUse(asking("agent"), { deps: w.deps }));
        const { request } = w.asked[0];
        expect(stoppedOf(request)).toEqual([
            ["roomy", null],
            ["tight", null],
            ["soon", "limit"],
            ["late", "limit"],
            ["lapsed", "plan"],
            ["lost", "login"],
            ["gone", "plan"],
        ]);
        expect(request.accounts[0].room).toBe("5 h 26% used, week 3% used");
        expect(request.accounts[1].room).toBe("5 h 60% used, week 40% used, read 3 h ago");
        expect(request.ticked).toEqual(["acc_roomy"]);
        const rows = consentNotice(request, w.now).rows ?? [];
        expect(rows.slice(-3).map((row) => [row.title, row.detail, row.available, row.selectable])).toEqual([
            ["lapsed", "Its plan is expired", false, false],
            ["lost", "Needs a new login", false, false],
            ["gone", "Its plan is expired", false, false],
        ]);
        // One at a limit can still be ticked: it takes its turn when the limit ends.
        expect(rows.find((row) => row.title === "soon")).toMatchObject({ available: false });
        expect(rows.find((row) => row.title === "soon")?.selectable).toBeUndefined();
    });

    test("a saved yes and a saved pool skip a dead account", async () => {
        const w = world([entry("lapsed"), entry("work"), entry("personal")]);
        w.limits = [reading(w, "lapsed", { session: 0, week: 0 }, free)];
        await saveAnswer(use, {
            yes: { accounts: ["acc_lapsed", "acc_work"], howLong: "today", capUsd: null, via: "dialog" },
        });
        const session = await openAiUse(asking("person", { prefer: ["acc_lapsed"] }), { deps: w.deps });
        expect(session.account()?.name).toBe("work");
        expect(await session.call((resolved, tag) => spend(resolved, tag))).toBe("work");
        expect(w.asked).toHaveLength(0);

        await takeBack("clips");
        await setPool("clips", ["acc_lapsed", "acc_personal"], { toolTitle: "Clips", offers: use.offers });
        await stopOf(openAiUse(asking("background"), { deps: w.deps }));
        expect(w.asked[0].request.ticked).toEqual(["acc_personal"]);
    });

    test("a yes with only dead accounts asks again and says why", async () => {
        const w = world();
        w.limits = [reading(w, "work", { session: 0, week: 0 }, orgGone)];
        await saveAnswer(use, { yes: { accounts: ["acc_work"], howLong: "today", capUsd: null, via: "dialog" } });
        await stopOf(openAiUse(asking("background"), { deps: w.deps }));
        const { request } = w.asked[0];
        expect(request.why).toEqual({ kind: "stopped", accounts: [{ id: "acc_work", why: "plan", until: null }] });
        expect(request.ticked).toEqual(["acc_personal"]);
        const notice = consentNotice(request, w.now);
        expect(notice.title).toBe("Your Claude plan is expired");
        expect(notice.reason).toStartWith('The plan of "work" is expired.');
    });

    test("a count that was left out is not counted", async () => {
        const w = world();
        const ask = Object.assign(asking("person"), { counted: undefined });
        await stopOf(openAiUse(ask, { deps: w.deps }));
        expect(w.asked[0].request.guess).toBeNull();
    });
});

describe("accounts in turn", () => {
    const yesFor = (accounts: string[]) =>
        saveAnswer(use, { yes: { accounts, howLong: "today", capUsd: null, via: "dialog" } });

    test("a 429 on the first is answered by the second, and the run stays there", async () => {
        const w = world();
        await yesFor(["acc_work", "acc_personal"]);
        const session = await openAiUse(asking("person"), { deps: w.deps });
        const work = async (resolved: ResolvedBinding, tag: UsageTag) => {
            if (resolved.account.id === "acc_work") {
                throw limited();
            }

            return spend(resolved, tag);
        };
        expect(await session.call(work)).toBe("personal");
        expect(await session.call(work)).toBe("personal");
        expect(w.log).toEqual(["bind work", "bind personal", "bind personal"]);
        expect(w.asked).toHaveLength(0);
    });

    test("all stopped asks again with why, and goes on with the same call", async () => {
        const w = world([entry("work"), entry("personal")]);
        await yesFor(["acc_work"]);
        w.answers.push({ status: "done", picked: ["acc_personal"], remember: "1h" });
        const session = await openAiUse(asking("person"), { deps: w.deps });
        const name = await session.call(async (resolved, tag) => {
            if (resolved.account.id === "acc_work") {
                throw limited();
            }

            return spend(resolved, tag);
        });
        expect(name).toBe("personal");
        expect(w.asked[0].request.why).toMatchObject({ kind: "stopped", accounts: [{ id: "acc_work" }] });
    });

    test("with no account left to offer the run stops at the limit and says so", async () => {
        const w = world([entry("work")]);
        const until = new Date(Date.now() + 3_600_000).toISOString();
        w.limits = [
            {
                provider: "anthropic-sub",
                accountId: "acc_work",
                accountName: "work",
                fetchedAt: new Date().toISOString(),
                limits: [{ key: "five_hour", label: "5h", kind: "session", percentUsed: 100, resetsAt: until }],
            },
        ];
        await yesFor(["acc_work"]);
        const session = await openAiUse(asking("person"), { deps: w.deps });
        const stop = await stopOf(
            session.call(async () => {
                throw limited();
            })
        );
        expect(stop.code).toBe("limit");
        expect(stop.until?.toISOString()).toBe(until);
        expect(w.asked).toHaveLength(0);
        expect(w.notices).toHaveLength(1);
        expect(w.notices[0].title).toBe("Clips could not use your Claude account");
    });

    test("an account preferred by the work and not covered asks again", async () => {
        const w = world();
        await yesFor(["acc_work"]);
        await stopOf(openAiUse(asking("background", { prefer: ["acc_personal"] }), { deps: w.deps }));
        expect(w.asked[0].request.why).toEqual({ kind: "other-account" });
    });

    test("a spent money cap ends also a yes for always, and asks again", async () => {
        const w = world([entry("api", "anthropic")]);
        w.answers.push({ status: "done", picked: ["acc_api"], remember: "always" });
        const session = await openAiUse(asking("person"), { deps: w.deps });
        await session.call((resolved, tag) => spend(resolved, tag, 0.99));
        expect(readConsent().tools.clips.uses.script.yes?.capUsd).toBe(1);
        expect((await stopOf(session.call((resolved, tag) => spend(resolved, tag)))).code).toBe("waiting");
        expect(w.asked.map((a) => a.request.why.kind)).toEqual(["first", "over"]);
    });

    test("a spent money cap leaves the newer yes of another run", async () => {
        const w = world([entry("api", "anthropic"), entry("work")]);
        await saveOnce(["acc_api"], 1);
        const paid = await openAiUse(asking("background"), { deps: w.deps });
        await paid.call((resolved, tag) => spend(resolved, tag, 0.99));
        await saveOnce(["acc_work"]);
        const other = await openAiUse(asking("background"), { deps: w.deps });
        expect((await stopOf(paid.call((resolved, tag) => spend(resolved, tag)))).code).toBe("waiting");
        await other.call((resolved, tag) => spend(resolved, tag));
        expect(w.log).toEqual(["bind api", "ask", "bind work"]);
    });
});

describe("a yes that ends while the session is open", () => {
    const yesFor = (accounts: string[]) =>
        saveAnswer(use, { yes: { accounts, howLong: "1h", capUsd: null, via: "dialog" } });

    test("a yes that was taken back is asked again before the next call binds", async () => {
        const w = world();
        await yesFor(["acc_work"]);
        const session = await openAiUse(asking("background"), { deps: w.deps });
        await session.call((resolved, tag) => spend(resolved, tag));
        await takeBack("clips");
        expect((await stopOf(session.call((resolved, tag) => spend(resolved, tag)))).code).toBe("waiting");
        expect(w.log).toEqual(["bind work", "ask"]);
    });

    test("two runs with a yes for one run each work side by side, and a take back stops both", async () => {
        const w = world();
        await saveOnce(["acc_work"]);
        const first = await openAiUse(asking("background"), { deps: w.deps });
        await saveOnce(["acc_work"]);
        const second = await openAiUse(asking("background"), { deps: w.deps });
        await first.call((resolved, tag) => spend(resolved, tag));
        await second.call((resolved, tag) => spend(resolved, tag));
        expect(w.log).toEqual(["bind work", "bind work"]);

        await takeBack("clips");
        await saveOnce(["acc_work"]);
        const third = await openAiUse(asking("background"), { deps: w.deps });
        expect((await stopOf(first.call((resolved, tag) => spend(resolved, tag)))).code).toBe("waiting");
        await third.call((resolved, tag) => spend(resolved, tag));
        expect(w.log).toEqual(["bind work", "bind work", "ask", "bind work"]);
    });

    test("a yes past its end does not bind", async () => {
        const w = world();
        await yesFor(["acc_work"]);
        const session = await openAiUse(asking("background"), { deps: w.deps });
        w.now = new Date(Date.now() + 2 * 3_600_000);
        expect((await stopOf(session.call((resolved, tag) => spend(resolved, tag)))).code).toBe("waiting");
        expect(w.log).toEqual(["ask"]);
    });

    test("an answer to a question that was taken back saves no yes", async () => {
        const w = world();
        w.deps.ask = async (request) => {
            await takeBack("clips");
            return { id: request.id, reason: null, via: "app-window", status: "done", remember: "always" };
        };
        expect((await stopOf(openAiUse(asking("person"), { deps: w.deps }))).code).toBe("waiting");
        expect(readConsent().tools.clips.uses.script.yes).toBeNull();
    });

    test("an answer with no account stops the run, also when an older yes stands", async () => {
        const w = world();
        await yesFor(["acc_work"]);
        w.answers.push({ status: "done", picked: [], remember: "1h" });
        const stop = await stopOf(openAiUse(asking("person", { prefer: ["acc_personal"] }), { deps: w.deps }));
        expect(stop.code).toBe("no-account");
    });

    test("an answer with no account takes no older yes when its question was replaced", async () => {
        const w = world();
        await yesFor(["acc_work"]);
        w.deps.ask = async (request) => {
            await saveOpen(use, "a-newer-question");
            return { id: request.id, reason: null, via: "app-window", status: "done", picked: [], remember: "1h" };
        };
        const asked = asking("person", { prefer: ["acc_personal"] });
        expect((await stopOf(openAiUse(asked, { deps: w.deps }))).code).toBe("no-account");
    });

    test("a named account that cannot answer is not replaced by another", async () => {
        const w = world();
        w.limits = [
            {
                ...{ provider: "anthropic-sub", accountId: "acc_personal", accountName: "personal" },
                fetchedAt: new Date().toISOString(),
                limits: [],
                planState: undefined,
            } as AccountUsageSnapshot,
        ];
        w.deps.target = (
            (target) => async (account, model) =>
                account.id === "acc_personal" ? null : target(account, model)
        )(w.deps.target);
        await yesFor(["acc_work"]);
        const stop = await stopOf(openAiUse(asking("person", { prefer: ["acc_personal"] }), { deps: w.deps }));
        expect(stop.code).toBe("no-account");
        expect(stop.message).toContain('"personal"');
        expect(w.log).toEqual([]);
    });
});

describe("what the question shows", () => {
    test("offers the recommended model first and says so, then the other current models of the provider", async () => {
        const w = world([entry("work")]);
        w.catalog = [
            { id: "sonnet", title: "Claude Sonnet 5.6" },
            { id: "other-model", title: "Claude Opus 5.5" },
        ];

        await stopOf(openAiUse(asking("agent"), { deps: w.deps }));

        expect(w.asked[0].request.accounts[0].models.map((model) => model.title)).toEqual([
            "Claude Sonnet 5.6, low effort, recommended",
            "Claude Opus 5.5",
        ]);
    });

    test("the text lies in a file of the sends folder while the question is open, and never in the journal", async () => {
        const w = world();
        await stopOf(openAiUse(asking("agent"), { deps: w.deps }));

        const sent = w.asked[0].request.sends.text;
        if ("later" in sent) {
            throw new Error("expected a file");
        }

        expect(readFileSync(sent.file, "utf8")).toBe("The whole text.");
        expect(statSync(sent.file).mode & 0o777).toBe(0o600);
        expect(dirname(sent.file)).toBe(sendsFolder());
        const stored = w.journal.get(w.asked[0].request.id);
        expect(stored?.request.textFile?.file).toBe(sent.file);
        expect(SafeJSON.stringify(stored)).not.toContain("The whole text.");
        expect(requestPlainText(consentNotice(w.asked[0].request, w.now))).toContain(
            `The text that is sent: ${sent.file}`
        );
    });

    test.each([
        ["withdrawn", (w: World, id: string) => w.journal.withdraw(id)],
        ["declined", (w: World, id: string) => w.journal.settle(id, "declined")],
    ])("the text goes when the question is %s", async (_how, end) => {
        const w = world();
        await stopOf(openAiUse(asking("agent"), { deps: w.deps }));
        const { id, sends } = w.asked[0].request;
        const file = "file" in sends.text ? sends.text.file : "";

        expect(existsSync(file)).toBe(true);
        await end(w, id);
        expect(existsSync(file)).toBe(false);
    });

    test("a take back and a replaced question remove the text", async () => {
        const first = writeSendsFile("first-question", "one");
        const second = writeSendsFile("second-question", "two");

        await saveOpen(use, "first-question");
        await saveOpen(use, "second-question");
        expect([existsSync(first.file), existsSync(second.file)]).toEqual([false, true]);
        await takeBack("clips");
        expect(existsSync(second.file)).toBe(false);
    });

    test("a later start removes what no open question names, and only inside the folder", () => {
        const kept = writeSendsFile("kept", "text");
        const left = writeSendsFile("left-by-a-crash", "text");
        const outside = join(home, "outside.txt");
        writeFileSync(outside, "a file of the person");

        sweepSendsFiles({ open: new Set([kept.file]) });
        expect(existsSync(left.file)).toBe(true);
        sweepSendsFiles({ open: new Set([kept.file]), now: Date.now() + 60 * 60_000 });
        removeSendsFile(outside);
        removeSendsFile(join(sendsFolder(), "..", "..", "..", "outside.txt"));

        expect([existsSync(kept.file), existsSync(left.file), existsSync(outside)]).toEqual([true, false, true]);
    });
});

describe("who started the work", () => {
    test("a scheduled task is told by what the daemon gives its children", () => {
        const agent = spyOn(person, "agentHere").mockReturnValue(null);
        env.testing.set("GENESIS_TOOLS_TASK", "work-intake");
        env.testing.set("GENESIS_TOOLS_TASK_EVERY", "every 30 minutes");

        try {
            expect(startedHere()).toEqual({ kind: "schedule", task: "work-intake", every: "30 minutes" });
        } finally {
            env.testing.unset("GENESIS_TOOLS_TASK");
            env.testing.unset("GENESIS_TOOLS_TASK_EVERY");
            agent.mockRestore();
        }
    });

    test("an agent is named with its harness, and a command without what the person typed", () => {
        const agent = spyOn(person, "agentHere").mockReturnValue("claude-code");

        try {
            expect(startedHere()).toMatchObject({ kind: "agent", harness: "claude" });
            agent.mockReturnValue(null);
            const started = startedHere();
            expect(started.kind).toBe("command");
            expect(started).toEqual({ kind: "command", command: expect.stringMatching(/^tools [a-z0-9.-]+$/i) });
        } finally {
            agent.mockRestore();
        }
    });
});

describe("telling", () => {
    test("one notification names the account and counts the cached tokens", async () => {
        const w = world();
        await saveAnswer(use, { yes: { accounts: ["acc_work"], howLong: "today", capUsd: null, via: "dialog" } });
        const session = await openAiUse(asking("person"), { deps: w.deps });
        await session.call((resolved, tag) => spend(resolved, tag));
        await session.close();
        await session.close();
        expect(w.notices).toHaveLength(1);
        expect(w.notices[0]).toMatchObject({
            id: "ai-use:clips:script",
            title: "Clips used your Claude account",
            message: '"work": 13,070 tokens. It writes a script. Today: 1 run, 13,070 tokens.',
            only: ["system"],
        });
        expect(w.notices[0].execute).toContain("--usage-tool");
    });

    test("nothing answered, nothing is told", async () => {
        const w = world();
        await saveAnswer(use, { yes: { accounts: ["acc_work"], howLong: "today", capUsd: null, via: "dialog" } });
        const session = await openAiUse(asking("person"), { deps: w.deps });
        await session.close();
        expect(w.notices).toHaveLength(0);
    });
});
