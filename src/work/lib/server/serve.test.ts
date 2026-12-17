import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Reply } from "@genesiscz/utils/output/reply";
import { type ClientAuth, workServerClient } from "@genesiscz/utils/work/remote/client";
import { openWorkDb } from "@genesiscz/utils/work/store/db";
import { selectChanges } from "@genesiscz/utils/work/store/rows";
import { WORK_DEVICE_TOKEN_PREFIX } from "../../hosts/server";
import { defaultWorkServerConfig, migrateWorkServerConfig, type WorkServerConfig } from "./config";
import { deviceCookieAttributes } from "./people-entry";
import { startWorkServer, type WorkServer } from "./serve";

const PROJECT = "ServeTest";

interface Joined {
    token?: string;
    person: { id: string; handle: string };
    access: string;
}

/** The test preload points the home at a temp folder, so this server runs a temp store on a free port. */
function configOf(patch: Partial<WorkServerConfig> = {}): WorkServerConfig {
    return { ...defaultWorkServerConfig(), listen: { host: "127.0.0.1", port: 0 }, ...patch };
}

function clientOf(base: string, auth: ClientAuth = { kind: "none" }) {
    return workServerClient({ base, auth });
}

/** The data of a reply that must succeed; a refusal fails the test with its codes. */
function dataOf<T>(reply: Reply<unknown>): T {
    if (!reply.ok) {
        throw new Error(reply.diagnostics.map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`).join("; "));
    }

    return reply.data as T;
}

describe("tools work serve", () => {
    let server: WorkServer;
    let dana: Joined & { token: string };
    let clientDir: string;

    beforeAll(async () => {
        server = await startWorkServer(configOf(), { vault: false });
        clientDir = mkdtempSync(join(tmpdir(), "work-serve-client-"));
        mkdirSync(join(clientDir, "assets"));
        writeFileSync(join(clientDir, "index.html"), "<!doctype html><title>work</title>");
        writeFileSync(join(clientDir, "assets", "app.js"), "console.log(1);");
    });

    afterAll(async () => {
        await server.stop();
        rmSync(clientDir, { recursive: true, force: true });
    });

    test("a store with no admin prints one code, and the first admin joins with it as a machine", async () => {
        expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect(server.firstAdminCode).not.toBeNull();

        const joined = await clientOf(server.url).auth<Joined>("invite", "redeem", {
            code: server.firstAdminCode,
            deviceName: "desk",
            keep: "token",
        });

        expect(joined.access).toBe("admin");
        expect(joined.token).toStartWith(WORK_DEVICE_TOKEN_PREFIX);
        dana = { ...joined, token: joined.token ?? "" };
    });

    test("an add through the server records the person in the change row, and about names the server", async () => {
        const client = clientOf(server.url, { kind: "bearer", token: async () => dana.token });
        const added = await client.call("add", { title: "Served item", type: "task" }, { call: { project: PROJECT } });

        const id = dataOf<{ items: { id: string }[] }>(added).items[0].id;
        const db = openWorkDb();

        try {
            expect(selectChanges(db, id)[0].actor.person?.id).toBe(dana.person.id);
        } finally {
            db.close();
        }

        const about = await client.call("about", {}, { call: { project: PROJECT } });

        const facts = dataOf<{ cannot: Record<string, string> }>(about);
        expect(facts).toMatchObject({
            store: { kind: "server", url: server.url },
            person: { id: dana.person.id, access: "admin" },
        });
        // No vault key on this host: about says so, and the client hides what needs it.
        expect(Object.keys(facts.cannot)).toContain("vault");
    });

    test("a browser on the loopback address keeps its cookie: no Secure on plain http to a loopback host", async () => {
        const admin = clientOf(server.url, { kind: "bearer", token: async () => dana.token });
        const alice = await admin.call("peopleAdd", { handle: "alice", name: "Alice", access: "member" });

        const aliceId = dataOf<{ person: { id: string } }>(alice).person.id;
        const { code } = await admin.codes({ kind: "invite", person: aliceId });
        const answer = await fetch(`${server.url}/api/work/auth/invite/redeem`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: server.url, "x-work-surface": "web" },
            body: SafeJSON.stringify({ code, deviceName: "browser", keep: "cookie" }, { strict: true }),
        });
        const cookie = answer.headers.get("set-cookie") ?? "";

        expect(answer.status).toBe(200);
        expect(cookie).toStartWith(`work_device=${WORK_DEVICE_TOKEN_PREFIX}`);
        expect(cookie).toContain("HttpOnly");
        expect(cookie).not.toContain("Secure");
        expect(deviceCookieAttributes("https://work.example.test")).toContain("Secure");
        expect(deviceCookieAttributes("http://work.example.test")).toContain("Secure");
        expect(deviceCookieAttributes("http://localhost:3079")).not.toContain("Secure");
    });

    test("a client build without work-client.json gets the server's own answer", async () => {
        const answer = await fetch(`${server.url}/work-client.json`);

        expect(answer.status).toBe(200);
        expect(await answer.json()).toEqual({ server: server.url });
    });

    test("a restart with an admin who has a device prints no code, and serves the client build", async () => {
        await server.stop();
        server = await startWorkServer(configOf({ client: { dir: clientDir } }), { vault: false });

        expect(server.firstAdminCode).toBeNull();
        expect(await (await fetch(`${server.url}/board/w_abc`)).text()).toContain("<title>work</title>");
        expect(await (await fetch(`${server.url}/assets/app.js`)).text()).toBe("console.log(1);");
        expect((await fetch(`${server.url}/assets/missing.js`)).status).toBe(404);
        expect(await (await fetch(`${server.url}/work-client.json`)).json()).toEqual({ server: server.url });

        writeFileSync(join(clientDir, "work-client.json"), '{"server":"https://elsewhere.example.test"}');
        expect(await (await fetch(`${server.url}/work-client.json`)).json()).toEqual({
            server: "https://elsewhere.example.test",
        });

        const health = await clientOf(server.url).healthz();
        expect(health.entry).toBe("people");
    });

    test("the saved config fills its defaults, and keeps the client origins it names", () => {
        const config = migrateWorkServerConfig({ clientOrigins: ["https://app.example.test"] });

        expect(config.version).toBe(1);
        expect(config.listen).toEqual({ host: "127.0.0.1", port: 3079 });
        expect(config.clientOrigins).toEqual(["https://app.example.test"]);
        expect(config.identity.providers.invite.ttlMinutes).toBeGreaterThan(0);
    });
});
