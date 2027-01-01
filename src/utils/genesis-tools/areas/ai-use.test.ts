import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { consentNotice } from "@genesiscz/utils/ai/consent/notice";
import { readConsent, saveAnswer, setPool } from "@genesiscz/utils/ai/consent/store";
import type { ConsentRequest } from "@genesiscz/utils/ai/consent/types";
import { writeSnapshotsCache } from "@genesiscz/utils/ai/usage-poll/legacy-cache";
import { gatesAuditPath } from "@genesiscz/utils/audit/gates";
import { env } from "@genesiscz/utils/env";
import { createConfigStore } from "@genesiscz/utils/genesis-tools/actions/config";
import { createAreaEventBus } from "@genesiscz/utils/genesis-tools/actions/events";
import type { EngineDeps } from "@genesiscz/utils/genesis-tools/actions/registry";
import { runAreaAction } from "@genesiscz/utils/genesis-tools/actions/run";
import { memoryStateStore } from "@genesiscz/utils/genesis-tools/actions/state";
import { AREAS } from "@genesiscz/utils/genesis-tools/areas";
import type { ServiceDoor } from "@genesiscz/utils/genesis-tools/service/clients";
import { defineAction, defineArea } from "../actions/define";
import { consentList } from "./ai-use";
import { createRequestJournal } from "./person/journal";
import { requestOutcomeSchema, requestSchema } from "./person/request";
import { appProcessRequest } from "./person/surfaces";

let home: string;
beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "gt-ai-use-"));
    env.testing.set("GENESIS_TOOLS_HOME", home);
});
afterEach(() => env.testing.unset("GENESIS_TOOLS_HOME"));

function deps(options: { agent?: boolean; service?: ServiceDoor } = {}): EngineDeps {
    return {
        config: createConfigStore({ registry: AREAS, file: join(home, "config.json") }),
        state: memoryStateStore(),
        facts: {
            platform: () => "darwin",
            isAgent: () => options.agent ?? false,
            isTest: () => false,
            appBundle: () => ({ installed: false, launcher: false, routingOff: false, path: "/Applications/None.app" }),
            appManifest: () => null,
            hasDisplay: async () => false,
            hasTerminal: () => false,
        },
        app: { rpc: async () => ({ ok: false, error: { code: "refused_in_test", message: "test" } }) },
        builder: null,
        events: createAreaEventBus(),
        now: () => new Date(),
        ...(options.service ? { service: options.service } : {}),
    };
}

const use = {
    tool: "clips",
    toolTitle: "Clips",
    use: "script",
    title: "Write and check a script",
    covers: "scripts of your videos",
    notCovered: [],
    offers: [],
};
const request: ConsentRequest = {
    id: "ai-use:clips:script:1",
    use: {
        tool: "clips",
        toolTitle: "Clips",
        use: "script",
        title: use.title,
        covers: use.covers,
        notCovered: [],
    },
    purpose: "It writes a script.",
    startedBy: { kind: "command", command: "tools clips script" },
    sends: { sources: [], text: { later: "The text is built later." } },
    guess: null,
    why: { kind: "first" },
    accounts: [
        {
            id: "acc_work",
            name: "work",
            provider: "anthropic-sub",
            costs: "plan",
            room: null,
            stopped: null,
            usd: null,
            models: [{ id: "sonnet", title: "Claude Sonnet 5.6" }],
        },
    ],
    ticked: ["acc_work"],
};

describe("asking", () => {
    test("ask shows the dialog of the request and gives back how long and which accounts", async () => {
        const shown: unknown[] = [];
        // The person area's delivery is the window; here it answers instead.
        const person = defineArea({
            area: "person",
            summary: "fixture",
            actions: {
                askNow: defineAction({
                    summary: "fixture",
                    args: requestSchema,
                    result: requestOutcomeSchema,
                    native: async (ctx) => {
                        shown.push(ctx.args);
                        return {
                            id: ctx.args.id,
                            status: "done" as const,
                            reason: null,
                            via: "app-window",
                            picked: ["acc_work"],
                            remember: "1h",
                        };
                    },
                }),
            },
        });
        const journal = createRequestJournal({ dir: join(home, "requests") });
        const service: ServiceDoor = { journal, hasClient: () => true, present: async () => Promise.reject() };
        const outcome = await runAreaAction({ ...AREAS, person }, "aiUse.ask", request, deps({ service }));
        expect(outcome.status === "ran" && outcome.value).toMatchObject({
            status: "done",
            remember: "1h",
            picked: ["acc_work"],
        });
        expect(shown).toHaveLength(1);
        expect(journal.get(request.id)?.request).toMatchObject({
            title: "Clips wants to use your Claude account",
            buttons: { confirm: "Use it" },
        });
    });
});

describe("the second way of a question", () => {
    const stored = { ...consentNotice(request), createdAt: new Date().toISOString() };

    test("starts behind when the person's setting says no focus, and in front on a click", () => {
        const quiet = { dialog: { takesFocus: false } };
        expect(appProcessRequest(stored, quiet)).toMatchObject({ background: true, request: { takesFocus: false } });
        expect(appProcessRequest({ ...stored, takesFocus: true }, quiet).background).toBe(false);
        expect(appProcessRequest(stored, {}).background).toBe(false);
    });

    test("a question of another area follows the person's focus setting", async () => {
        const shown: unknown[] = [];
        const service = {
            journal: createRequestJournal(),
            hasClient: () => true,
            present: async (asked: { id: string; takesFocus?: boolean }) => {
                shown.push(asked.takesFocus);
                return { id: asked.id, status: "declined" as const, reason: null, via: "app-window" };
            },
        } as unknown as ServiceDoor;
        const engine = deps({ service });
        engine.facts = { ...engine.facts, hasDisplay: async () => true };
        await engine.config.set("person.dialog", { takesFocus: false });
        await runAreaAction(AREAS, "aiUse.ask", request, engine);
        expect(shown).toEqual([false]);
    });
});

describe("what was said", () => {
    const yes = () =>
        saveAnswer(use, { yes: { accounts: ["acc_work", "acc_gone"], howLong: "1h", capUsd: null, via: "dialog" } });

    test("the list names the accounts, leaves out one that is gone and says what never was asked", async () => {
        await yes();
        const list = consentList(
            readConsent(),
            [{ id: "acc_work", name: "work", provider: "anthropic-sub", costs: "plan" }],
            new Date()
        );
        expect(list.tools[0].pool).toEqual([{ id: "acc_work", name: "work" }]);
        expect(list.tools[0].uses[0]).toMatchObject({ state: "yes", howLong: "1h", accounts: [{ name: "work" }] });
        const none = consentList(readConsent(), [], new Date());
        expect(none.tools[0].uses[0].state).toBe("never");
    });

    test("the list says which providers each tool takes, as the tool's own door offers them", async () => {
        const offers = [{ provider: "anthropic-sub", model: "model-a", modelTitle: "Model A" }];
        await saveAnswer({ ...use, offers }, { no: { until: null } });
        expect(consentList(readConsent(), [], new Date()).tools[0].providers).toEqual(["anthropic-sub"]);

        await setPool("notes", ["acc_work"], { toolTitle: "Notes", offers });
        const notes = consentList(readConsent(), [], new Date()).tools.find((entry) => entry.tool === "notes");
        expect(notes).toMatchObject({ title: "Notes", providers: ["anthropic-sub"] });
    });

    test("the list marks an account that cannot work and puts it at the end", async () => {
        const reading = (name: string, extra: object) => ({
            provider: "anthropic-sub",
            accountId: `acc_${name}`,
            accountName: name,
            fetchedAt: new Date().toISOString(),
            limits: [],
            ...extra,
        });
        await writeSnapshotsCache({
            "anthropic-sub": {
                alias: "claude",
                displayName: "Claude",
                prominent: [],
                accounts: [
                    reading("lapsed", { plan: { name: "claude_free", status: "canceled" } }),
                    reading("work", {}),
                ],
            },
        });
        const config = spyOn(AiConfigStore, "readOnly").mockImplementation(
            async () =>
                ({
                    accounts: () =>
                        ["lapsed", "work"].map((name) => ({
                            id: `acc_${name}`,
                            name,
                            provider: "anthropic-sub",
                            enabled: true,
                            billing: { mode: "subscription" },
                        })),
                }) as unknown as AiConfigStore
        );

        try {
            const outcome = await runAreaAction(AREAS, "aiUse.list", {}, deps());
            expect(outcome.status === "ran" ? outcome.value : outcome).toMatchObject({
                accounts: [{ name: "work" }, { name: "lapsed", stopped: "plan" }],
            });
        } finally {
            config.mockRestore();
        }
    });

    test("an empty home lists nothing", async () => {
        const outcome = await runAreaAction(AREAS, "aiUse.list", {}, deps());
        expect(outcome.status === "ran" && outcome.value).toEqual({
            notice: { after: "each-run" },
            tools: [],
            accounts: [],
        });
    });

    test("the trail of a take back names only what was taken", async () => {
        await yes();
        await saveAnswer({ ...use, use: "titles" }, { no: { until: null } });
        await runAreaAction(AREAS, "aiUse.takeBack", { tool: "clips" }, deps());
        const revoked = readFileSync(gatesAuditPath(), "utf8")
            .split("\n")
            .find((line) => line.includes('"revoked"'));
        expect(revoked).toContain(`"use":"${use.use}"`);
        expect(revoked).not.toContain('"titles"');
    });

    test("an agent may take back but not choose the accounts or what is told", async () => {
        await yes();
        for (const [name, args] of [
            ["aiUse.setPool", { tool: "clips", accounts: ["acc_work"] }],
            ["aiUse.setNotice", { after: "off" }],
        ] as const) {
            const refused = await runAreaAction(AREAS, name, args, deps({ agent: true }));
            expect(refused.status).toBe("unreachable");
        }

        expect(readConsent().notice.after).toBe("each-run");
        expect(readConsent().tools.clips.pool).toEqual(["acc_work", "acc_gone"]);
        const taken = await runAreaAction(AREAS, "aiUse.takeBack", { tool: "clips" }, deps({ agent: true }));
        expect(taken.status === "ran" && taken.value).toEqual({ taken: 1 });
        const audit = readFileSync(gatesAuditPath(), "utf8");
        expect(audit).toContain('"gate":"ai-use"');
        expect(audit).toContain('"howLong":"1h"');
        expect(audit).not.toContain("It writes");
    });
});
