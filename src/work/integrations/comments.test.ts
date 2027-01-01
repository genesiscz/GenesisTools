/** The comment that goes out to GitHub, GitLab and Azure DevOps, each over a fake server, and the owner's yes before it. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { AzAuthError } from "@app/azure-devops/cli.utils";
import { env } from "@genesiscz/utils/env";
import { createRequestJournal } from "@genesiscz/utils/genesis-tools/areas/person/journal";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import type { Integration } from "@genesiscz/utils/work/integrations/types";
import { Octokit } from "octokit";
import { agentPort } from "../agents/port";
import { azureDevopsIntegration } from "./azure-devops";
import { githubIntegration } from "./github";
import { gitlabIntegration } from "./gitlab";
import { outboxPerson } from "./person";
import { integrationPort } from "./port";

const text = "Hotovo.\n\n`npm test` passes.";
const send = ({ actions }: Integration, page: string, settings: Record<string, unknown> = {}) =>
    actions.comment.run({ page, text }, { settings, signal: AbortSignal.timeout(2000) });

let calls: { method: string; path: string; body: unknown }[] = [];
let status = 201;
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(request) {
            const { pathname } = new URL(request.url);
            calls.push({ method: request.method, path: pathname, body: await request.json() });
            return Response.json(
                { id: 91, html_url: "https://github.com/acme/web/pull/12#issuecomment-91" },
                { status }
            );
        },
    });
});
afterAll(() => server.stop(true));
afterEach(() => {
    calls = [];
    status = 201;
});

describe("github", () => {
    const github = () =>
        githubIntegration(
            undefined,
            undefined,
            async () => new Octokit({ baseUrl: server.url.origin, throttle: { enabled: false } })
        );

    test.each(["https://github.com/acme/web/pull/12", "https://github.com/acme/web/issues/12#top"])(
        "%s",
        async (page) => {
            expect(await send(github(), page)).toEqual({ ok: true, ref: expect.stringContaining("#issuecomment-91") });
            expect(calls).toEqual([
                { method: "POST", path: "/repos/acme/web/issues/12/comments", body: { body: text } },
            ]);
        }
    );

    test("one POST, also when the answer is an error of the server", async () => {
        status = 502;
        await expect(send(github(), "https://github.com/acme/web/pull/12")).rejects.toThrow();
        expect(calls).toHaveLength(1);
        status = 404;
        expect(await send(github(), "https://github.com/acme/web/pull/12")).toMatchObject({ ok: false });
        expect(await send(github(), "https://example.com/acme/web/pull/12")).toMatchObject({ ok: false });
        expect(calls).toHaveLength(2);
    });
});

describe("gitlab", () => {
    const hosts: (string | undefined)[] = [];
    const gitlab = () =>
        gitlabIntegration(async (host) => {
            hosts.push(host);
            return { host: server.url.origin, token: "made-up" };
        });
    const page = "https://git.example.com/shop/web/-/merge_requests/7";

    test("a merge request and an issue, with the token of the host of the page", async () => {
        expect(await send(gitlab(), `${page}?tab=notes`)).toEqual({ ok: true, ref: `${page}#note_91` });
        await send(gitlab(), "https://git.example.com/shop/web/-/issues/8");
        expect(calls).toEqual([
            { method: "POST", path: "/api/v4/projects/shop%2Fweb/merge_requests/7/notes", body: { body: text } },
            { method: "POST", path: "/api/v4/projects/shop%2Fweb/issues/8/notes", body: { body: text } },
        ]);
        expect(hosts).toEqual(["https://git.example.com", "https://git.example.com"]);
    });

    test("one POST, and a Mac that is not signed in sends nothing", async () => {
        status = 500;
        await expect(send(gitlab(), page)).rejects.toThrow();
        expect(calls).toHaveLength(1);
        const signedOut = gitlabIntegration(() => Promise.reject(new Error("No token.\nWays to add one")));
        expect(await send(signedOut, page)).toEqual({ ok: false, error: "No token." });
    });
});

describe("azure devops", () => {
    const config = join(makeTempDir("ado-comment"), "config.json");
    const settings = { config };
    const page = "https://dev.azure.com/acme/Web%20Shop/_workitems/edit/77";
    const sent: unknown[] = [];
    const azure = (fail?: Error) =>
        azureDevopsIntegration(undefined, async ({ project }) => ({
            async addComment(comment) {
                if (fail) {
                    throw fail;
                }

                sent.push({ project, ...comment });
                return { id: 5 } as Awaited<ReturnType<import("@app/azure-devops/api").Api["addComment"]>>;
            },
        }));

    beforeEach(() => {
        sent.length = 0;
    });
    beforeAll(() => {
        const file = { org: "https://dev.azure.com/acme", project: "Other", projectId: "p", apiResource: "r" };
        return Bun.write(config, SafeJSON.stringify(file, { strict: true }));
    });

    test("a work item of the organization, in the project of its page", async () => {
        expect(await send(azure(), page, settings)).toEqual({ ok: true, ref: `${page}#5` });
        expect(sent).toEqual([{ project: "Web Shop", workItemId: 77, text, format: "markdown" }]);
    });

    test("not to another organization, not without a config, and not when the sign-in ended", async () => {
        expect(await send(azure(), page.replace("acme", "umbrella"), settings)).toMatchObject({ ok: false });
        expect(await send(azure(), page)).toMatchObject({ ok: false });
        expect(sent).toEqual([]);
        expect(await send(azure(new AzAuthError("sign in again", "", null)), page, settings)).toEqual({
            ok: false,
            error: "sign in again",
        });
        await expect(send(azure(new Error("lost")), page, settings)).rejects.toThrow("lost");
        expect(sent).toEqual([]);
    });

    test.each([
        ["a config file that does not parse", "{ not json"],
        ["a config file with no organization", "{}"],
    ])("%s sends nothing, and says so", async (_name, content) => {
        const broken = join(makeTempDir("ado-broken"), "config.json");
        await Bun.write(broken, content);
        expect(await send(azure(), page, { config: broken })).toMatchObject({ ok: false });
        expect(sent).toEqual([]);
    });
});

describe("a step before the request", () => {
    test("a sign-in that fails, and a link that does not decode, send nothing", async () => {
        const github = githubIntegration(undefined, undefined, () => Promise.reject(new Error("no gh sign-in")));
        expect(await send(github, "https://github.com/acme/web/pull/12")).toEqual({
            ok: false,
            error: "no gh sign-in",
        });
        const gitlab = gitlabIntegration(async () => ({ host: server.url.origin, token: "made-up" }));
        expect(await send(gitlab, "https://git.example.com/shop/%E0%A4/-/issues/3")).toMatchObject({ ok: false });
        expect(calls).toEqual([]);
    });
});

describe("a send window that closed before the POST", () => {
    const run = ({ actions }: Integration, page: string, signal: AbortSignal, settings = {}) =>
        actions.comment.run({ page, text }, { settings, signal });

    test("github, gitlab and azure devops send nothing, and say so", async () => {
        const closed = { ok: false as const, error: "the time to send it ran out before it left this Mac" };
        let window = new AbortController();
        const github = githubIntegration(undefined, undefined, async () => {
            window.abort();
            return new Octokit({ baseUrl: server.url.origin, throttle: { enabled: false } });
        });
        expect(await run(github, "https://github.com/acme/web/pull/12", window.signal)).toEqual(closed);

        window = new AbortController();
        const gitlab = gitlabIntegration(async () => {
            window.abort();
            return { host: server.url.origin, token: "made-up" };
        });
        expect(await run(gitlab, "https://git.example.com/shop/web/-/issues/8", window.signal)).toEqual(closed);

        window = new AbortController();
        let added = 0;
        const azure = azureDevopsIntegration(undefined, async () => {
            window.abort();
            return {
                async addComment() {
                    added++;
                    throw new Error("not reached");
                },
            };
        });
        const config = join(makeTempDir("ado-late"), "config.json");
        const file = { org: "https://dev.azure.com/acme", project: "Other", projectId: "p", apiResource: "r" };
        await Bun.write(config, SafeJSON.stringify(file, { strict: true }));
        const page = "https://dev.azure.com/acme/Web%20Shop/_workitems/edit/77";
        expect(await run(azure, page, window.signal, { config })).toEqual(closed);
        expect(added).toBe(0);
        expect(calls).toEqual([]);
    });
});

describe("a test process that took its sandbox home away", () => {
    test("starts no agent and reaches nobody outside", async () => {
        let starts = 0;
        const agents = agentPort({
            load: async () => ({
                launchOptions: () => Promise.reject(new Error("not used")),
                async startAgent() {
                    starts++;
                    return { started: true, name: "a", workspace: null, cwd: null, error: null };
                },
            }),
        });

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: undefined }, async () => {
            const ask = { agent: "codex", account: "work", folder: "App", name: "n", prompt: "p" };
            expect(await agents.start(ask)).toMatchObject({ launched: false });
            expect(integrationPort().person()).toBeNull();
        });
        expect(starts).toBe(0);
    });

    test("the checkout of a project is looked for in the home of the test", async () => {
        mkdirSync(join(env.paths.getHome(), "Tresors", "Projects", "acme-comments", ".git"), { recursive: true });
        expect(await agentPort().folder({ project: "acme-comments", madeIn: null })).toBe("acme-comments");
    });
});

describe("the owner's yes", () => {
    const ask = { id: "work-out:abc:1", title: "Send this comment to acme/web#12?", text };
    const setup = () => {
        const requests = createRequestJournal({ dir: makeTempDir("outbox-requests") });
        const shown: string[] = [];
        const person = outboxPerson({ journal: () => requests, show: (id) => void shown.push(id), sandboxed: false });

        if (person === null) {
            throw new Error("a home that is no sandbox reaches the owner");
        }

        return { requests, shown, person };
    };

    test("is the button of the window that showed the exact text", async () => {
        const { requests, shown, person } = setup();
        await person.ask(ask);
        await person.ask(ask);
        expect(shown).toEqual([ask.id]);
        expect(requests.get(ask.id)?.request).toMatchObject({ reason: text, buttons: { confirm: "Send it" } });
        expect(await person.answer(ask)).toBe("waits");
        await requests.settle(ask.id, "done", null, { via: "app-window", method: "click" });
        expect(await person.answer(ask)).toBe("yes");
        // A yes to one text is no yes to another one under the same id.
        expect(await person.answer({ ...ask, text: "something else" })).toBe("closed");
    });

    test.each(["notification", "request-list"])("is not a click that shows nothing (%s)", async (via) => {
        const { requests, person } = setup();
        await person.ask(ask);
        await requests.settle(ask.id, "done", null, { via, method: "click" });
        expect(await person.answer(ask)).toBe("closed");
    });

    test("a sandbox home does not reach him", () => {
        expect(outboxPerson({ sandboxed: true })).toBeNull();
    });

    test("a no is a no, and a question that is taken back waits no more", async () => {
        const { requests, person } = setup();
        await person.ask(ask);
        await requests.settle(ask.id, "declined", null, { via: "app-window", method: "click" });
        expect(await person.answer(ask)).toBe("no");
        await person.ask({ ...ask, id: "work-out:abd:1" });
        await person.takeBack("work-out:abd:1");
        expect(await person.answer({ ...ask, id: "work-out:abd:1" })).toBe("closed");
        expect(requests.pending()).toEqual([]);
    });
});
