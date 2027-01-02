/** The sources whose open work comes into triage: GitHub, GitLab, Azure DevOps and Mail, each over fake reads. */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdoHttpError } from "@app/azure-devops/cli.utils";
import type { AdoReads } from "@app/azure-devops/lib/my-work";
import { type GitHubReads, gitHubReads, type SearchAnswer } from "@app/github/lib/my-work";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { MacDatabaseError } from "@genesiscz/utils/macos/MacDatabase";
import type { IncomingAsk, IncomingMail } from "@genesiscz/utils/macos/mail/incoming";
import type { WaitingMail } from "@genesiscz/utils/macos/mail/waiting";
import type { JudgeLine, JudgeVerdict } from "@genesiscz/utils/work/integrations/judge";
import type { IntegrationConfig } from "@genesiscz/utils/work/integrations/shapes";
import type { Integration, Page, PageInput, RunTally } from "@genesiscz/utils/work/integrations/types";
import { ghRunner } from "../triggers/github-pr";
import { azureDevopsIntegration } from "./azure-devops";
import { githubIntegration } from "./github";
import { gitlabIntegration } from "./gitlab";
import { type MailApp, mailIntegration } from "./mail";

type GhSpawn = { env?: Record<string, string | undefined> };

const at = (minute: number) => new Date(Date.UTC(2026, 11, 31, 8, minute)).toISOString();

function configOf(scopes: string[], settings: Record<string, unknown> = {}): IntegrationConfig {
    const from = "2026-12-17";
    const places = Object.fromEntries(scopes.map((scope) => [scope, { project: "Shop", from }]));
    const ai = { callsPerDay: 40, about: "", notes: true };
    return { enabled: true, project: "Home", from, scopes: places, settings, ai, approvals: {} };
}

/** Reads to the end, as the engine does, each time from the cursor of the page before. */
async function read(
    { reads }: Integration,
    config: IntegrationConfig,
    limit = 25,
    { looking = false, judge }: Partial<Pick<PageInput, "looking" | "judge">> = {}
) {
    const tally: RunTally = { read: 0, counts: {}, unnamed: new Set(), seen: new Set() };
    const entries: Page["entries"][number][] = [];
    let cursor: unknown = null;

    for (let n = 0; n < 100; n++) {
        const signal = AbortSignal.timeout(2000);
        const input = { config, cursor, since: null, limit, looking, signal, tally, outcomes: new Map(), judge };
        const page = await reads?.page(input, () => true);

        if (page?.kind !== "page") {
            return { blocked: page, tally, entries };
        }

        entries.push(...page.entries);
        cursor = page.cursor ?? cursor;

        if (!page.more) {
            break;
        }
    }

    return { blocked: null, tally, entries };
}

/** The event outside that ends each item. */
const ends = ({ entries }: { entries: Page["entries"][number][] }) =>
    entries.map(({ watch }) => [watch?.kind, watch?.on, watch?.arg, watch?.effect]);

const seen = ({ entries }: { entries: Page["entries"][number][] }) =>
    entries.map(({ title, origin: { key, who, place, link } }) => ({ title, key, who, place, link }));

describe("github", () => {
    type Row = SearchAnswer["items"][number];
    const second = (minute: number) => at(minute).replace(".000Z", "Z");
    const row = (id: number, updated: string, extra: Partial<Row> = {}): Row => ({
        id,
        number: id,
        title: `change ${id}`,
        html_url: `https://github.com/acme/web/pull/${id}`,
        repository_url: "https://api.github.com/repos/acme/web",
        updated_at: updated,
        user: { login: "bob" },
        ...extra,
    });

    /** GitHub's search over arrays: it honours the range and the page, and gives equal seconds in no useful order. */
    function fake(all: { review?: Row[]; issues?: Row[]; pulls?: Row[] }, extra: Partial<SearchAnswer> = {}) {
        const asked: string[] = [];
        const reads: GitHubReads = {
            login: async () => "alice",
            repository: async (name) => name,
            async search({ q, page }) {
                asked.push(q);
                const [from, to] = /updated:(\S+)\.\.(\S+)/.exec(q)?.slice(1) ?? [];
                const rows = q.includes("review-requested")
                    ? all.review
                    : q.includes("is:issue")
                      ? all.issues
                      : all.pulls;
                const hits = (rows ?? [])
                    .filter(({ updated_at }) => updated_at >= from && updated_at <= to)
                    .sort((a, b) => a.updated_at.localeCompare(b.updated_at) || b.id - a.id);
                const items = hits.slice((page - 1) * 100, page * 100);
                return { total_count: hits.length, incomplete_results: false, items, ...extra };
            },
        };
        return { asked, reads };
    }

    const github = (reads: GitHubReads | null) =>
        githubIntegration(
            async () => reads,
            () => new Date("2026-12-31T12:00:00Z")
        );
    const config = configOf(["acme/web"]);

    test("files a review that waits for him and what is assigned to him, with its page and its author", async () => {
        const link = (id: number) => `https://github.com/acme/web/pull/${id}`;
        const issue = "https://github.com/acme/web/issues/2";
        const { reads } = fake({
            review: [row(1, second(1))],
            issues: [row(2, second(2), { title: "the login is slow", user: { login: "alice" }, html_url: issue })],
            pulls: [row(3, second(3), { user: null })],
        });
        const found = await read(github(reads), config);
        expect(ends(found)).toEqual([
            ["github-pr", "review-done", "alice", "finish"],
            ["github-issue", "closed", undefined, "finish"],
            ["github-pr", "ended", undefined, "finish"],
        ]);
        expect(seen(found)).toEqual([
            {
                title: "Review: change 1",
                key: "github:1/review",
                who: { name: "bob", self: false },
                place: "acme/web#1",
                link: link(1),
            },
            {
                title: "the login is slow",
                key: "github:2/assigned",
                who: { name: "alice", self: true },
                place: "acme/web#2",
                link: issue,
            },
            { title: "change 3", key: "github:3/assigned", who: null, place: "acme/web#3", link: link(3) },
        ]);
    });

    test("a look names a repository that nobody named, and files nothing of it", async () => {
        const other = { repository_url: "https://api.github.com/repos/other/tool" };
        const { asked, reads } = fake({ review: [row(1, second(1), other), row(2, second(2))] });
        const { entries, tally } = await read(github(reads), config, 25, { looking: true });
        expect(asked.filter((q) => q.includes("repo:"))).toEqual([]);
        expect(entries.map(({ title }) => title)).toEqual(["Review: change 2"]);
        expect([...tally.unnamed]).toEqual(["other/tool"]);
    });

    test("reads each change once over many pages, also when a hundred share one second", async () => {
        const review = Array.from({ length: 230 }, (_, n) => row(n + 1, second(n < 60 ? 1 : n < 210 ? 2 : 3)));
        const pulls = Array.from({ length: 20 }, (_, n) => row(n + 1000, second(2)));

        for (const limit of [7, 25, 200]) {
            const { entries } = await read(github(fake({ review, pulls }).reads), config, limit);
            expect(entries).toHaveLength(250);
            expect(new Set(entries.map(({ origin }) => origin.key)).size).toBe(250);
        }
    });

    test("leaves what changed in the last two minutes for the next read", async () => {
        const { asked, reads } = fake({ review: [row(1, second(1)), row(2, "2026-12-31T11:59:30Z")] });
        expect((await read(github(reads), config)).entries).toHaveLength(1);
        expect(asked[0]).toContain("..2026-12-31T11:58:00Z");
    });

    test("reads with the gh login, also when the environment holds a token", async () => {
        const sent: (string | null)[] = [];
        env.testing.set("GITHUB_TOKEN", "env-token");
        // Like the real `gh auth token`: a token of its environment comes before the stored login.
        let stored: string | null = "gh-token";
        const gh = spyOn(Bun, "spawnSync").mockImplementation(((_cmd: string[], options: GhSpawn) => {
            const token = (options.env ?? env.getProcessEnv()).GITHUB_TOKEN ?? stored;
            return { exitCode: token === null ? 1 : 0, stdout: Buffer.from(`${token ?? ""}\n`) };
        }) as typeof Bun.spawnSync);
        let runner = "";
        const web = spyOn(globalThis, "fetch").mockImplementation((async (_url, init) => {
            sent.push(new Headers(init?.headers).get("authorization"));
            return Response.json({ login: "alice" });
        }) as typeof fetch);

        try {
            await gitHubReads()?.login(AbortSignal.timeout(2000));
            const echo = ["/bin/sh", "-c", 'printf %s "$GH_TOKEN"'];
            runner = (await ghRunner()(echo, { cwd: tmpdir(), timeoutMs: 2000 })).stdout;
            stored = null;
            await gitHubReads()?.login(AbortSignal.timeout(2000));
        } finally {
            gh.mockRestore();
            web.mockRestore();
            env.testing.unset("GITHUB_TOKEN");
        }

        expect(sent).toEqual(["token gh-token", "token env-token"]);
        expect(runner).toBe("gh-token");
    });

    test("a real run searches the named repositories only, and a name has no case", async () => {
        const { asked, reads } = fake({ review: [row(1, second(1))] });
        const found = await read(github(reads), configOf(["Acme/Web", "acme/shop"]));
        expect(asked).toHaveLength(3);
        expect(asked.every((q) => q.includes(" repo:Acme/Web repo:acme/shop updated:"))).toBe(true);
        expect(found.entries.map(({ project }) => project)).toEqual(["Shop"]);
    });

    test("a named repository that is gone or renamed is blocked by its name, and nothing is searched", async () => {
        const { asked, reads } = fake({ review: [row(1, second(1))] });
        const names: Record<string, string | null> = { "acme/web": "acme/site", "acme/gone": null };
        const moved = { ...reads, repository: async (name: string) => names[name] ?? null };
        const { blocked } = await read(github(moved), configOf(["acme/web", "acme/gone"]));
        expect(blocked).toMatchObject({ kind: "blocked", code: "bad-settings" });
        expect(blocked?.kind === "blocked" && blocked.reason).toContain(
            "acme/web is now acme/site; acme/gone is not there"
        );
        expect(asked).toEqual([]);
    });

    test("a capped search goes on from its last moment, and one moment over the cap is an error", async () => {
        const spread = Array.from({ length: 1200 }, (_, n) => row(n + 1, second(n < 700 ? 1 : 2)));
        const capped = (rows: Row[]): GitHubReads => {
            const { reads } = fake({ review: rows });
            return {
                ...reads,
                async search(ask) {
                    if (ask.page > 10) {
                        throw new Error("GitHub answers no page past the cap");
                    }

                    return reads.search(ask);
                },
            };
        };
        const { entries } = await read(github(capped(spread)), config, 200);
        expect(new Set(entries.map(({ origin }) => origin.key)).size).toBe(1200);
        const one = Array.from({ length: 1200 }, (_, n) => row(n + 1, second(1)));
        await expect(read(github(capped(one)), config)).rejects.toThrow("More matches changed at");
    });

    test("asks for the reviews of his teams only when he wants them", async () => {
        const alone = fake({});
        await read(github(alone.reads), config);
        expect(alone.asked[0]).toContain("is:open is:pr user-review-requested:@me");
        const teams = fake({});
        const search: GitHubReads["search"] = async (ask) => {
            teams.asked.push(ask.q);
            const mine = [row(1, second(1))];
            // GitHub's team search holds the requests that name him too.
            const items = ask.q.includes("user-review-requested")
                ? mine
                : ask.q.includes("review-requested")
                  ? [...mine, row(2, second(2))]
                  : [];
            return { total_count: items.length, incomplete_results: false, items };
        };
        const found = await read(github({ ...teams.reads, search }), configOf(["acme/web"], { teams: true }));
        // The one that names him ends with his own review. The one of a team ends when nobody is asked any more.
        expect(ends(found)).toEqual([
            ["github-pr", "review-done", "alice", "finish"],
            ["github-pr", "review-done", undefined, "finish"],
        ]);
        expect(teams.asked[1]).toContain("is:open is:pr review-requested:@me");
    });

    test("no token and a refused token are blocked with the way to sign in, and never nothing new", async () => {
        const login = () => Promise.reject(Object.assign(new Error("Bad credentials"), { status: 401 }));

        for (const reads of [null, { ...fake({}).reads, login }]) {
            const { blocked } = await read(github(reads), config);
            expect(blocked).toMatchObject({ kind: "blocked", fix: { command: "gh auth login" } });
        }
    });

    test("a limit and an answer with matches left out fail the run, so the cursor stays", async () => {
        const search = () => Promise.reject(Object.assign(new Error("rate limit"), { status: 403 }));
        await expect(read(github({ ...fake({}).reads, search }), config)).rejects.toThrow("rate limit");
        const cut = fake({ review: [row(1, second(1))] }, { incomplete_results: true });
        await expect(read(github(cut.reads), config)).rejects.toThrow("ran out of time");
    });
});

describe("gitlab", () => {
    const answers = new Map<string, unknown[]>();
    const asked: URL[] = [];
    let status = 200;
    let server: ReturnType<typeof Bun.serve>;

    beforeAll(() => {
        server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch(request) {
                const url = new URL(request.url);
                asked.push(url);

                if (status !== 200) {
                    return new Response("no", { status });
                }

                if (url.pathname === "/api/v4/user") {
                    return Response.json({ username: "alice" });
                }

                const project = /^\/api\/v4\/projects\/([^/]+)$/.exec(url.pathname)?.[1];

                if (project !== undefined) {
                    const name = decodeURIComponent(project);
                    return name === "acme/gone"
                        ? new Response("no", { status: 404 })
                        : Response.json({ path_with_namespace: name === "acme/old" ? "acme/new" : name });
                }

                if (url.pathname.endsWith("/reviewers")) {
                    const iid = Number(url.pathname.split("/").at(-2));
                    const state = iid === 9 ? "approved" : "unreviewed";
                    return Response.json([{ state, user: { username: "alice" } }]);
                }

                const list = url.searchParams.has("reviewer_username") ? "review" : url.pathname.split("/").at(-1);
                return Response.json(answers.get(list ?? "") ?? [], { headers: { "x-next-page": "" } });
            },
        });
    });
    afterAll(() => server.stop(true));

    const gitlab = () => gitlabIntegration(async () => ({ host: `http://127.0.0.1:${server.port}`, token: "t" }));
    const row = (id: number, updated: string, mark: string, author = "bob") => ({
        id,
        iid: id,
        title: `change ${id}`,
        web_url: `https://gitlab.example.com/acme/web/-/${mark === "!" ? "merge_requests" : "issues"}/${id}`,
        updated_at: updated,
        author: { username: author },
        references: { full: `acme/web${mark}${id}` },
    });

    test("one feed over three lists, in the order of time also when the host writes another time zone", async () => {
        answers.set("review", [row(1, "2026-12-31T10:03:00.000+02:00", "!")]);
        answers.set("merge_requests", [row(2, at(1), "!")]);
        answers.set("issues", [row(2, at(2), "#", "alice")]);
        const all = await read(gitlab(), configOf(["acme/web"]));
        const found = seen(all);
        expect(ends(all)).toEqual([
            ["gitlab-mr", "ended", undefined, "finish"],
            ["gitlab-issue", "closed", undefined, "finish"],
            ["gitlab-mr", "review-done", "alice", "finish"],
        ]);
        const host = `127.0.0.1:${server.port}`;
        expect(found.map(({ title, key, place }) => [title, key, place])).toEqual([
            ["change 2", `gitlab:${host}/mr-2/assigned`, "acme/web!2"],
            ["change 2", `gitlab:${host}/issue-2/assigned`, "acme/web#2"],
            ["Review: change 1", `gitlab:${host}/mr-1/review`, "acme/web!1"],
        ]);
        expect(found[1].who).toEqual({ name: "alice", self: true });
        const mine = asked.find(({ searchParams }) => searchParams.get("not[author_username]") === "alice");
        expect(mine?.searchParams.get("state")).toBe("opened");
        expect(mine?.searchParams.get("sort")).toBe("asc");
    });

    test("a real run asks each named project for its own lists, and a look asks the whole host", async () => {
        answers.clear();
        asked.length = 0;
        await read(gitlab(), configOf(["acme/web"]));
        const lists = () => asked.map(({ pathname }) => pathname).filter((path) => /(requests|issues)$/.test(path));
        expect(lists().sort()).toEqual([
            "/api/v4/projects/acme%2Fweb/issues",
            "/api/v4/projects/acme%2Fweb/merge_requests",
            "/api/v4/projects/acme%2Fweb/merge_requests",
        ]);
        asked.length = 0;
        await read(gitlab(), configOf(["acme/web"]), 25, { looking: true });
        expect(lists().sort()).toEqual(["/api/v4/issues", "/api/v4/merge_requests", "/api/v4/merge_requests"]);
        const { blocked } = await read(gitlab(), configOf(["acme/gone", "acme/old"]));
        expect(blocked?.kind === "blocked" && blocked.reason).toContain(
            "acme/gone is not there, or this login cannot see it; acme/old is now acme/new"
        );
    });

    test("a review that he gave already is counted, not filed", async () => {
        answers.clear();
        answers.set("review", [row(8, at(1), "!"), row(9, at(2), "!")]);
        const { entries, tally } = await read(gitlab(), configOf(["acme/web"]));
        expect(entries.map(({ title }) => title)).toEqual(["Review: change 8"]);
        expect(tally.counts).toEqual({ "reviewed-already": 1 });
    });

    test("a missing token, a refused one and a host that does not answer say so", async () => {
        const none = gitlabIntegration(() => Promise.reject(new Error("No GitLab token.\n   ways to add one")));
        expect((await read(none, configOf(["acme/web"]))).blocked).toMatchObject({ reason: "No GitLab token." });
        status = 401;
        const refused = await read(gitlab(), configOf(["acme/web"]));
        status = 200;
        expect(refused.blocked).toMatchObject({ code: "grant-missing", kind: "blocked" });
        // The project's name stands in the URL of the error, and it must not read as a dead connection.
        status = 403;
        await expect(read(gitlab(), configOf(["acme/websocket-ui"]))).rejects.toThrow("403");
        status = 200;
        const closed = Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
        const away = azureDevopsIntegration({
            getProjectId: async () => "p1",
            runWiql: () => Promise.reject(closed),
            getWorkItems: () => Promise.reject(closed),
        });
        expect((await read(away, adoConfig())).blocked).toMatchObject({ code: "no-answer", fix: null });
    });
});

function adoConfig(scopes = ["Portal"]) {
    const config = join(mkdtempSync(join(tmpdir(), "work-ado-")), "config.json");
    writeFileSync(config, SafeJSON.stringify({ org: "https://dev.azure.com/acme", project: "Other" }));
    return configOf(scopes, { config });
}

describe("azure devops", () => {
    type Items = Awaited<ReturnType<AdoReads["getWorkItems"]>>;

    function fake(count: number) {
        const asked: string[] = [];
        const reads: AdoReads = {
            getProjectId: async () => "p1",
            async runWiql(wiql) {
                asked.push(wiql);
                const from = /ChangedDate\] >= '([^']+)'/.exec(wiql)?.[1] ?? "";
                const ids = Array.from({ length: count }, (_, n) => n + 1).filter((id) => at(id) >= from);
                return { queryType: "flat", workItems: ids.map((id) => ({ id, url: "" })) };
            },
            // The server gives them in no order that a caller may rely on, and drops zero milliseconds.
            getWorkItems: async (ids) =>
                new Map(
                    [...ids].reverse().map((id) => {
                        const changed = at(id).replace(".000Z", "Z");
                        const people = { assignee: "Alice A", createdBy: id === 1 ? "Alice A" : "Bob B" };
                        const rawFields = { "System.TeamProject": "Portal" };
                        return [
                            id,
                            { id, rev: 1, title: `item ${id}`, state: "New", changed, url: "", ...people, rawFields },
                        ];
                    })
                ) as unknown as Items,
        };
        return { asked, reads };
    }

    test("files what is assigned to him, with the page of the item's own project", async () => {
        const { asked, reads } = fake(2);
        expect(seen(await read(azureDevopsIntegration(reads), adoConfig()))).toEqual([
            {
                title: "item 1",
                key: "azure-devops:dev.azure.com/acme/1/assigned",
                who: { name: "Alice A", self: true },
                place: "Portal 1",
                link: "https://dev.azure.com/acme/Portal/_workitems/edit/1",
            },
            {
                title: "item 2",
                key: "azure-devops:dev.azure.com/acme/2/assigned",
                who: { name: "Bob B", self: false },
                place: "Portal 2",
                link: "https://dev.azure.com/acme/Portal/_workitems/edit/2",
            },
        ]);
        const again = await read(azureDevopsIntegration(fake(1).reads), adoConfig());
        expect(ends(again)).toEqual([["ado-item", "closed", undefined, "finish"]]);
        expect(asked[0]).toContain("[System.State] NOT IN ('Closed', 'Done', 'Completed', 'Removed')");
    });

    test("the same number in another organization is another item, and the query names the projects", async () => {
        const other = join(mkdtempSync(join(tmpdir(), "work-ado-")), "config.json");
        writeFileSync(other, SafeJSON.stringify({ org: "https://dev.azure.com/Globex/", project: "Other" }));
        const { asked, reads } = fake(1);
        const found = await read(azureDevopsIntegration(reads), configOf(["Portal", "Bob's"], { config: other }));
        expect(found.entries.map(({ origin }) => origin.key)).toEqual(["azure-devops:dev.azure.com/globex/1/assigned"]);
        expect(asked[0]).toContain("AND [System.TeamProject] IN ('Portal', 'Bob''s')");
        const look = fake(1);
        await read(azureDevopsIntegration(look.reads), adoConfig(), 25, { looking: true });
        expect(look.asked[0]).not.toContain("TeamProject] IN");
    });

    test("a named project that the organization has not is blocked by its name", async () => {
        const { asked, reads } = fake(1);
        const missing = () => Promise.reject(new AdoHttpError({ method: "GET", url: "u", status: 404, body: "" }));
        const { blocked } = await read(azureDevopsIntegration({ ...reads, getProjectId: missing }), adoConfig());
        expect(blocked?.kind === "blocked" && blocked.reason).toContain("Portal is not there");
        expect(asked).toEqual([]);
    });

    test("reads each of 450 items once", async () => {
        const { entries } = await read(azureDevopsIntegration(fake(450).reads), adoConfig(), 60);
        expect(new Set(entries.map(({ origin }) => origin.key)).size).toBe(450);
        expect(entries).toHaveLength(450);
    });

    test("a file that is no config of the tool, does not parse or is not there is blocked with a sentence", async () => {
        const folder = mkdtempSync(join(tmpdir(), "work-ado-"));
        const answer = async (name: string, text?: string) => {
            const config = join(folder, name);

            if (text !== undefined) {
                writeFileSync(config, text);
            }

            const { blocked } = await read(azureDevopsIntegration(fake(1).reads), configOf(["Portal"], { config }));
            expect(blocked).toMatchObject({ code: "bad-settings", fix: { command: expect.any(String) } });
            return blocked?.kind === "blocked" ? blocked.reason : "";
        };
        expect(await answer("tsconfig.json", '{"compilerOptions":{}}')).toContain('has no "org" and "project"');
        expect(await answer("cut.json", '{"org":')).toContain("cannot be parsed");
        expect(await answer("missing.json")).toContain("missing.json");
    });

    test("without a config file and without a login it is blocked and names the fix", async () => {
        const { blocked } = await read(azureDevopsIntegration(fake(1).reads), configOf(["Portal"]));
        expect(blocked).toMatchObject({ code: "bad-settings" });
        const missing = await read(
            azureDevopsIntegration(fake(1).reads),
            configOf(["Portal"], { config: "/nowhere.json" })
        );
        expect(missing.blocked).toMatchObject({ code: "bad-settings" });
        const expired = () => Promise.reject(new Error("Please run 'az login' to setup account."));
        const out = azureDevopsIntegration({ getProjectId: async () => "p1", runWiql: expired, getWorkItems: expired });
        expect((await read(out, adoConfig())).blocked).toMatchObject({ fix: { command: "az login" } });
    });
});

describe("mail", () => {
    const mail = (row: number, extra: Partial<WaitingMail> = {}): WaitingMail => ({
        rowid: row,
        waitId: `<m${row}@example.org>`,
        subject: "The offer",
        sender: { name: "Ann Example", address: "ann@example.org" },
        account: "ACC-1",
        sentAt: new Date(at(row)).getTime() / 1000,
        known: true,
        ...extra,
    });

    function fake(mails: WaitingMail[]) {
        const state = { closed: 0, own: [] as readonly string[], waitSeconds: 0 };
        const integration = mailIntegration(
            async () => ({
                accounts: async () =>
                    new Map([
                        ["ACC-1", "work@example.com"],
                        ["ACC-2", "home@example.com"],
                    ]),
                sentFrom: async () => ["hello@example.com"],
                waiting({ own, after, limit, waitSeconds }) {
                    Object.assign(state, { own, waitSeconds });
                    const rest = mails.filter(({ rowid }) => rowid > (after ?? 0));
                    const page = rest.slice(0, limit);
                    return { mails: page, end: page.at(-1)?.rowid ?? null, more: rest.length > limit };
                },
                incoming: () => ({ mails: [], skipped: {}, end: null, more: false }),
                sent: () => expect.unreachable(),
                texts: async () => new Map(),
                answer: () => ({ state: "waiting" }),
                reply: () => expect.unreachable(),
                close: () => state.closed++,
            }),
            (rowid) => `https://links.example.com/mail/show/${rowid}`
        );
        return { integration, state };
    }

    test("a Mac without a message index says how to set Mail up, and one that refuses does not", async () => {
        const blockedWith = async (code: "not-found" | "no-access") => {
            const integration = mailIntegration(() => Promise.reject(new MacDatabaseError(code, "no")));
            return (await read(integration, configOf(["work@example.com"]))).blocked?.fix?.sentence;
        };
        expect(await blockedWith("not-found")).toContain("add an account in Mail");
        expect(await blockedWith("no-access")).toBe("Give GenesisTools Full Disk Access.");
    });

    test("a mail of a person he knows is an item that his answer ends, and only from a named account", async () => {
        const { integration, state } = fake([
            mail(1),
            mail(2, { account: "ACC-2" }),
            mail(3, { known: false }),
            mail(4, { account: "GONE" }),
            mail(5, { account: "ACC-2" }),
        ]);
        const got = await read(integration, configOf(["work@example.com"], { me: ["Alias@example.com"], days: 2 }), 2);
        expect(seen(got)).toEqual([
            {
                title: "Reply: The offer",
                key: "mail:<m1@example.org>",
                who: { name: "Ann Example", self: false },
                place: "The offer",
                link: "https://links.example.com/mail/show/1",
            },
        ]);
        expect(got.entries[0].watch).toMatchObject({ target: "message://%3Cm1@example.org%3E", kind: "mail" });
        expect(ends(got)).toEqual([["mail", "answered", undefined, "finish"]]);
        expect(got.tally.counts).toEqual({ stranger: 1, "scope-not-named": 3 });
        expect([...got.tally.unnamed]).toEqual(["home@example.com"]);
        expect(state).toMatchObject({
            own: ["work@example.com", "home@example.com", "hello@example.com", "alias@example.com"],
            waitSeconds: 2 * 86_400,
            closed: 3,
        });
    });

    test("without subjects, or without a subject, the item names the person and the account", async () => {
        const quiet = await read(fake([mail(1)]).integration, configOf(["work@example.com"], { subjects: false }));
        const bare = await read(
            fake([mail(1, { subject: "", sender: { name: null, address: "ann@example.org" } })]).integration,
            configOf(["work@example.com"])
        );
        expect(seen(quiet)[0]).toMatchObject({ title: "Reply to Ann Example", place: "work@example.com" });
        expect(seen(bare)[0]).toMatchObject({ title: "Reply to ann@example.org", place: "work@example.com" });
    });

    test("no grant and no index are blocked with the way to fix it, and another fault stays a fault", async () => {
        const refused = (error: Error) => mailIntegration(() => Promise.reject(error));
        const config = configOf(["work@example.com"]);

        for (const code of ["no-access", "not-found"] as const) {
            const { blocked } = await read(refused(new MacDatabaseError(code, "no")), config);
            expect(blocked).toMatchObject({
                code: "grant-missing",
                fix: { sentence: expect.stringContaining("Full Disk") },
            });
        }

        await expect(read(refused(new Error("malformed")), config)).rejects.toThrow("malformed");
    });

    describe("with a model that reads", () => {
        const incoming = (row: number, extra: Partial<IncomingMail> = {}): IncomingMail => ({
            rowid: row,
            id: `<m${row}@example.org>`,
            messageId: `<m${row}@example.org>`,
            subject: "The offer",
            sender: { name: "Ann Example", address: "ann@example.org" },
            account: "ACC-1",
            sentAt: new Date(at(row)).getTime() / 1000,
            from: "person",
            names: "to",
            flagged: false,
            written: 0,
            recent: 1,
            dropped: 0,
            standing: [],
            ...extra,
        });
        let asks: IncomingAsk[];
        let opened: number[][];
        let shown: JudgeLine[];

        function box(mails: IncomingMail[], app: MailApp = { runs: () => true, start: async () => {} }) {
            asks = [];
            opened = [];
            return mailIntegration(
                async () => ({
                    accounts: async () =>
                        new Map([
                            ["ACC-1", "work@example.com"],
                            ["ACC-2", "home@example.com"],
                        ]),
                    sentFrom: async () => ["shared@example.com"],
                    waiting: () => expect.unreachable(),
                    incoming(ask) {
                        asks.push(ask);
                        return { mails, skipped: { promotion: 4 }, end: mails.at(-1)?.rowid ?? null, more: false };
                    },
                    async texts(rows) {
                        opened.push([...rows]);
                        return new Map(
                            rows.map((row) => [row, `Can you send it?\n> older words\nhttps://t.example/${row}`])
                        );
                    },
                    sent: () => expect.unreachable(),
                    answer: () => ({ state: "waiting" }),
                    reply: () => expect.unreachable(),
                    close: () => {},
                }),
                () => null,
                app
            );
        }

        const says =
            (verdict: Partial<JudgeVerdict>): PageInput["judge"] =>
            async (lines) => {
                shown = [...lines];
                const no = { mine: false, title: null, due: null, urgent: false, reply: false, waits: false };
                return { ok: true, verdicts: lines.map(() => ({ ...no, ...verdict })) };
            };
        const yes = says({ mine: true, title: "Send the offer to Ann", due: "2027-01-04", reply: true });

        test("it gets the facts and the first words of a named account's mail, and of no other account's", async () => {
            const integration = box([incoming(1, { written: 3, recent: 12 }), incoming(2, { account: "ACC-2" })]);
            const got = await read(integration, configOf(["work@example.com"], { never: ["News.example"] }), 25, {
                judge: yes,
            });
            expect(asks[0]).toMatchObject({ accounts: new Set(["ACC-1"]), never: ["news.example"], limit: 25 });
            expect(opened).toEqual([[1]]);
            expect(shown.map(({ text }) => text)).toEqual([
                "[a person; sent to him; he wrote 3 mails to this address; 12 mails from it in 90 days]\nFrom: Ann Example <ann@example.org>\nCan you send it?",
            ]);
            expect(got.tally.counts).toEqual({ promotion: 4, "scope-not-named": 1 });
            expect([...got.tally.unnamed]).toEqual(["home@example.com"]);
            expect(got.entries).toMatchObject([
                { title: "Send the offer to Ann", due: "2027-01-04", origin: { place: "The offer", quote: null } },
            ]);
            expect(ends(got)).toEqual([["mail", "answered", undefined, "finish"]]);
        });

        test("his answer ends only a task that an answer is all of, and a mailing has no answer to wait for", async () => {
            const config = configOf(["work@example.com"]);
            const pay = says({ mine: true, title: "Pay the bill" });
            expect(ends(await read(box([incoming(1)]), config, 25, { judge: pay }))).toEqual([
                ["mail", "answered", undefined, "note"],
            ]);
            const mailing = await read(box([incoming(1, { from: "mailing" })]), config, 25, { judge: yes });
            expect(mailing.entries).toHaveLength(1);
            expect(mailing.entries[0].watch).toBeUndefined();
        });

        test("a look opens no mail, and a mail without a text here says so to the model", async () => {
            const integration = box([incoming(1)]);
            const look = await read(integration, configOf(["work@example.com"]), 25, { judge: "not-asked" });
            expect(look.tally.counts).toMatchObject({ "no-judge": 1 });
            expect(opened).toEqual([]);
        });

        test("a closed Mail is said, or started behind the other windows when he wants that", async () => {
            let started = 0;
            let given: AbortSignal | undefined;
            const start = async (signal: AbortSignal) => {
                given = signal;
                started++;
            };
            const signal = AbortSignal.timeout(1000);
            const refresh = (settings: object) =>
                box([], { runs: () => false, start }).reads?.refresh?.(signal, settings);
            await expect(refresh({})).rejects.toThrow("Mail is closed");
            expect(started).toBe(0);
            await expect(refresh({ startMail: true })).rejects.toThrow("starts now");
            expect(started).toBe(1);
            expect(given).toBe(signal);
        });
    });
});
