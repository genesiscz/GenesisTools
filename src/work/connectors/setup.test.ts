import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { makeTempDir } from "@genesiscz/utils/paths";
import {
    _resetMasterKeyProviders,
    _resetSecretsForTest,
    _setMasterKeyProvidersForTest,
} from "@genesiscz/utils/security";
import { connectorConfigOf } from "@genesiscz/utils/work/connectors/config";
import { callWork, type WorkSession } from "@genesiscz/utils/work/handlers";
import { CAPABILITIES, type Capability, MAC_HOST_FACTS } from "@genesiscz/utils/work/hosting/needs";
import type { Actor } from "@genesiscz/utils/work/model/item";
import type { ConnectorPort, LegacyHandoffs, SessionDelivery } from "@genesiscz/utils/work/ports";
import { projectRuleLoader, setWorkConfigValue, workConfigPath } from "@genesiscz/utils/work/rules/load";
import { openWorkDb } from "@genesiscz/utils/work/store/db";
import { journalHead } from "@genesiscz/utils/work/store/rows";
import { depositHere } from "../doors/deposit";
import { connectorPort, connectorsFor } from ".";

const TOKEN = "dana-secret-token-1234";
const actor: Actor = {
    kind: "owner",
    harness: "cli",
    sessionId: null,
    sessionTitle: null,
    model: null,
    host: null,
    subagentId: null,
    project: "App",
    repoRoot: null,
    branch: null,
    commitSha: null,
};
const legacy: LegacyHandoffs = {
    write: async () => ({ ok: true }),
    check: async (actions) => actions.map(() => ({ ok: true })),
};
const delivery: SessionDelivery = {
    deliver: async () => ({ outcome: "unknown", to: null, at: "2026-12-17T00:00:00.000Z" }),
    place: async () => null,
};
const db = openWorkDb(join(makeTempDir("work-connector-setup-"), "work.db"));
const seen: { route: string; auth: string | null }[] = [];
const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
        const url = new URL(request.url);
        seen.push({ route: `${request.method} ${url.pathname}`, auth: request.headers.get("authorization") });

        if (url.pathname === "/api/v1/tasks/7") {
            return Response.json({ task: { id: 7, title: "outside title", status: "in_progress" } });
        }

        return Response.json({ tasks: [] });
    },
});
const baseUrl = `http://127.0.0.1:${server.port}`;
const logged: string[] = [];
const spies = (["trace", "debug", "info", "warn", "error", "fatal"] as const).map((level) =>
    spyOn(logger, level).mockImplementation((...args: unknown[]) => {
        logged.push(SafeJSON.stringify(args, { strict: true }) ?? "");
    })
);

function session(port: ConnectorPort): WorkSession {
    return {
        ctx: { db, actor, project: "App", ports: { legacy, delivery, connectors: port } },
        call: {},
        alive: async () => null,
        context: async () => {
            throw new Error("not used");
        },
    };
}

function codes(reply: { diagnostics: { code: string }[] }): string[] {
    return reply.diagnostics.map(({ code }) => code);
}

const macPort = () => connectorPort(db, projectRuleLoader({ project: "App" }), { has: MAC_HOST_FACTS.has });

beforeAll(async () => {
    const masterKey = randomBytes(32);
    _setMasterKeyProvidersForTest([
        {
            id: "keychain",
            available: async () => true,
            get: async () => masterKey,
            getSync: () => masterKey,
            set: async () => {},
        },
    ]);
    _resetSecretsForTest();
    const set = await setWorkConfigValue({
        path: "projects.App.rules.connectors.tracker",
        value: {
            enabled: false,
            linkTemplate: "https://tracker.example/t/{key}",
            settings: { project: "demo", mcp: { server: "tracker-mcp" } },
        },
    });
    expect(set.ok).toBe(true);
});

afterAll(async () => {
    for (const spy of spies) {
        spy.mockRestore();
    }

    await server.stop(true);
    db.close();
    _resetMasterKeyProviders();
    _resetSecretsForTest();
});

test("a host runs only the connectors whose needs it has", () => {
    const noReminders = new Set<Capability>(CAPABILITIES.filter((capability) => capability !== "reminders"));
    expect(Object.keys(connectorsFor(MAC_HOST_FACTS.has))).toEqual(["reminders", "tracker"]);
    expect(Object.keys(connectorsFor(noReminders))).toEqual(["tracker"]);
});

test("the API way: refused without a token, then a deposit, use, show, check and outside, and the token is in no reply or log", async () => {
    const slot = { kind: "connector-api-token", connector: "tracker", project: "App", baseUrl } as const;
    const port = macPort();

    expect(
        codes(await callWork("connectorUse", { connector: "tracker", project: "App", way: "api" }, session(port)))
    ).toEqual(["NO_TOKEN"]);
    expect(codes(await depositHere(slot, ""))).toEqual(["NO_TOKEN"]);

    expect(await depositHere(slot, ` ${TOKEN}\n`)).toMatchObject({ ok: true, data: { slot: slot.kind, saved: true } });
    // A repeat changes nothing; an empty secret keeps the saved one.
    expect(await depositHere(slot, "")).toMatchObject({ ok: true, data: { saved: false } });

    const used = await callWork("connectorUse", { connector: "tracker", project: "App", way: "api" }, session(port));
    expect(used).toMatchObject({
        ok: true,
        data: {
            enabled: false,
            ways: [
                { id: "mcp", ready: true, inUse: false },
                { id: "api", ready: true, inUse: true },
            ],
        },
    });

    const shown = await callWork("connectorShow", { connector: "tracker", project: "App" }, session(port));
    expect(shown).toMatchObject({
        ok: true,
        data: { settings: { transport: "api", api: { baseUrl, token: { type: "secure", saved: true } } } },
    });
    expect(SafeJSON.stringify(shown, { strict: true })).not.toContain(TOKEN);
    expect(await Bun.file(workConfigPath()).text()).not.toContain(TOKEN);

    const checked = await callWork("connectorCheck", { connector: "tracker", project: "App" }, session(port));
    expect(checked).toMatchObject({ ok: true, data: { way: "api", enabled: false, reached: expect.any(String) } });
    expect(seen.at(-1)).toEqual({ route: "GET /api/v1/projects/demo/tasks", auth: `Bearer ${TOKEN}` });

    const added = await callWork("add", { type: "task", title: "paired task" }, session(port));

    if (!added.ok) {
        throw new Error(codes(added).join(", "));
    }

    const id = SafeJSON.parse(SafeJSON.stringify(added.data, { strict: true }) ?? "{}", { strict: true }).items[0].id;
    db.run(
        "INSERT INTO pairings (item, connector, remote_key, born, origin, state, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [id, "tracker", "7", "local", "{}", "in-sync", "2026-12-17T00:00:00.000Z"]
    );
    const head = journalHead(db);
    expect(await callWork("outside", { ref: id }, session(port))).toMatchObject({
        ok: true,
        data: {
            pairings: [
                {
                    connector: "tracker",
                    remoteKey: "7",
                    url: "https://tracker.example/t/7",
                    remote: { remoteKey: "7", title: "outside title", status: "in_progress" },
                },
            ],
        },
    });
    expect(journalHead(db)).toBe(head);

    expect(
        await callWork("connectorUse", { connector: "tracker", project: "App", enabled: true }, session(port))
    ).toMatchObject({ ok: true, data: { enabled: true } });

    // The spy sees the lines of this run (a positive control), and none of them holds the token.
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.filter((line) => line.includes(TOKEN))).toEqual([]);
});

test("a host without MCP refuses the MCP way, and an unknown way is named", async () => {
    const noMcp = new Set<Capability>(CAPABILITIES.filter((capability) => capability !== "mcp"));
    const port = connectorPort(db, projectRuleLoader({ project: "App" }), { has: noMcp });
    const shown = await callWork("connectorShow", { connector: "tracker", project: "App" }, session(port));
    expect(shown).toMatchObject({ ok: true, data: { ways: [{ id: "mcp", ready: false }, { id: "api" }] } });
    expect(
        codes(await callWork("connectorUse", { connector: "tracker", project: "App", way: "mcp" }, session(port)))
    ).toEqual(["NO_CAPABILITY"]);
    expect(
        codes(await callWork("connectorUse", { connector: "tracker", project: "App", way: "fax" }, session(port)))
    ).toEqual(["NO_WAY"]);
    expect(codes(await callWork("connectorShow", { connector: "nope", project: "App" }, session(port)))).toEqual([
        "NO_CONNECTOR",
    ]);
});

test("a host without MCP does not turn on a connector whose way in use is MCP", async () => {
    const noMcp = new Set<Capability>(CAPABILITIES.filter((capability) => capability !== "mcp"));
    const port = connectorPort(db, projectRuleLoader({ project: "App" }), { has: noMcp });
    const set = await setWorkConfigValue({
        path: "projects.Hosted.rules.connectors.tracker",
        value: { enabled: false, settings: { project: "demo", mcp: { server: "tracker-mcp" } } },
    });
    expect(set.ok).toBe(true);

    expect(
        codes(await callWork("connectorUse", { connector: "tracker", project: "Hosted", enabled: true }, session(port)))
    ).toEqual(["NO_CAPABILITY"]);
    expect(await callWork("connectorShow", { connector: "tracker", project: "Hosted" }, session(port))).toMatchObject({
        data: { enabled: false },
    });
});

test("a sync after a use in the same session reads the settings that use wrote", async () => {
    const port = macPort();
    const set = await setWorkConfigValue({
        path: "projects.Later.rules.connectors.tracker",
        value: { enabled: false, settings: { project: "demo", mcp: { server: "tracker-mcp" } } },
    });
    expect(set.ok).toBe(true);
    const deps = port.syncDeps();
    await deps.loadRules({ project: "Later" });
    await callWork("connectorUse", { connector: "tracker", project: "Later", enabled: true }, session(port));

    const loaded = await deps.loadRules({ project: "Later" });
    expect(connectorConfigOf(loaded.rules.layers, "tracker").config?.enabled).toBe(true);
});

test("a use refused for its settings leaves the saved transport as it was", async () => {
    const set = await setWorkConfigValue({
        path: "projects.Side.rules.connectors.tracker",
        value: { enabled: false, settings: { mcp: { server: "desk-mcp" } } },
    });
    expect(set.ok).toBe(true);
    const before = await Bun.file(workConfigPath()).text();

    const refused = await callWork(
        "connectorUse",
        { connector: "tracker", project: "Side", way: "mcp", enabled: true },
        session(macPort())
    );
    expect(codes(refused)).toEqual(["BAD_SETTINGS"]);
    expect(await Bun.file(workConfigPath()).text()).toBe(before);
});

test("check and outside refuse a saved way the host cannot run, before anything opens it", async () => {
    const noMcp = new Set<Capability>(CAPABILITIES.filter((capability) => capability !== "mcp"));
    const port = connectorPort(db, projectRuleLoader({ project: "App" }), { has: noMcp });
    const transport = "projects.App.rules.connectors.tracker.settings.transport";
    expect((await setWorkConfigValue({ path: transport, value: "mcp" })).ok).toBe(true);

    try {
        expect(
            codes(await callWork("connectorCheck", { connector: "tracker", project: "App" }, session(port)))
        ).toEqual(["NO_CAPABILITY"]);

        const added = await callWork("add", { type: "task", title: "mcp paired task" }, session(port));

        if (!added.ok) {
            throw new Error(codes(added).join(", "));
        }

        const id = SafeJSON.parse(SafeJSON.stringify(added.data, { strict: true }) ?? "{}", { strict: true }).items[0]
            .id;
        db.run(
            "INSERT INTO pairings (item, connector, remote_key, born, origin, state, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [id, "tracker", "8", "local", "{}", "in-sync", "2026-12-17T00:00:00.000Z"]
        );
        const routes = seen.length;
        expect(await callWork("outside", { ref: id }, session(port))).toMatchObject({
            ok: true,
            data: {
                pairings: [
                    {
                        connector: "tracker",
                        remoteKey: "8",
                        remote: null,
                        problem: expect.stringContaining("needs mcp"),
                    },
                ],
            },
        });
        expect(seen.length).toBe(routes);
    } finally {
        expect((await setWorkConfigValue({ path: transport, value: "api" })).ok).toBe(true);
    }
});
