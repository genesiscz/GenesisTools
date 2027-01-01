/** The sources whose open work comes into triage: GitHub, GitLab, Azure DevOps and Mail, each over fake reads. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdoReads } from "@app/azure-devops/lib/my-work";
import type { GitHubReads, SearchAnswer } from "@app/github/lib/my-work";
import { SafeJSON } from "@genesiscz/utils/json";
import { MacDatabaseError } from "@genesiscz/utils/macos/MacDatabase";
import type { WaitingMail } from "@genesiscz/utils/macos/mail/waiting";
import type { IntegrationConfig } from "@genesiscz/utils/work/integrations/shapes";
import type { Integration, Page, RunTally } from "@genesiscz/utils/work/integrations/types";
import { azureDevopsIntegration } from "./azure-devops";
import { githubIntegration } from "./github";
import { gitlabIntegration } from "./gitlab";
import { mailIntegration } from "./mail";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 31, 8, minute)).toISOString();

function configOf(scopes: string[], settings: Record<string, unknown> = {}): IntegrationConfig {
    const from = "2026-12-17";
    const places = Object.fromEntries(scopes.map((scope) => [scope, { project: "Shop", from }]));
    return { enabled: true, project: "Home", from, scopes: places, settings, approvals: {} };
}

/** Reads to the end, as the engine does, each time from the cursor of the page before. */
async function read({ reads }: Integration, config: IntegrationConfig, limit = 25) {
    const tally: RunTally = { read: 0, counts: {}, unnamed: new Set(), seen: new Set() };
    const entries: Page["entries"][number][] = [];
    let cursor: unknown = null;

    for (let n = 0; n < 100; n++) {
        const input = { config, cursor, since: null, limit, signal: AbortSignal.timeout(2000), tally };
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

    test("names a repository that nobody named, and files nothing of it", async () => {
        const other = { repository_url: "https://api.github.com/repos/other/tool" };
        const { reads } = fake({ review: [row(1, second(1), other), row(2, second(2))] });
        const { entries, tally } = await read(github(reads), config);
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

    test("asks for the reviews of his teams only when he wants them", async () => {
        const alone = fake({});
        await read(github(alone.reads), config);
        expect(alone.asked[0]).toContain("is:open is:pr user-review-requested:@me");
        const teams = fake({ review: [row(1, second(1))] });
        const found = await read(github(teams.reads), configOf(["acme/web"], { teams: true }));
        // The request may name a team of his and not him, so the item ends when nobody is asked any more.
        expect(ends(found)).toEqual([["github-pr", "review-done", undefined, "finish"]]);
        expect(teams.asked[0]).toContain("is:open is:pr review-requested:@me");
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
        const closed = Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
        const away = azureDevopsIntegration({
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
                key: "azure-devops:1/assigned",
                who: { name: "Alice A", self: true },
                place: "Portal 1",
                link: "https://dev.azure.com/acme/Portal/_workitems/edit/1",
            },
            {
                title: "item 2",
                key: "azure-devops:2/assigned",
                who: { name: "Bob B", self: false },
                place: "Portal 2",
                link: "https://dev.azure.com/acme/Portal/_workitems/edit/2",
            },
        ]);
        const again = await read(azureDevopsIntegration(fake(1).reads), adoConfig());
        expect(ends(again)).toEqual([["ado-item", "closed", undefined, "finish"]]);
        expect(asked[0]).toContain("[System.State] NOT IN ('Closed', 'Done', 'Completed', 'Removed')");
    });

    test("reads each of 450 items once", async () => {
        const { entries } = await read(azureDevopsIntegration(fake(450).reads), adoConfig(), 60);
        expect(new Set(entries.map(({ origin }) => origin.key)).size).toBe(450);
        expect(entries).toHaveLength(450);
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
        const out = azureDevopsIntegration({ runWiql: expired, getWorkItems: expired });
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
                answer: () => ({ state: "waiting" }),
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
});
