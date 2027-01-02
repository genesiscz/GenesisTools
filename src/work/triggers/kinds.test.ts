import { describe, expect, test } from "bun:test";
import type { TriggerDef, TriggerKind } from "@genesiscz/utils/work/triggers/types";
import { type AdoItemFacts, adoItemKind } from "./ado-item";
import { dateKind } from "./date";
import { githubIssueKind } from "./github-issue";
import { type GitHubPrView, githubPrKind } from "./github-pr";
import { gitlabIssueKind } from "./gitlab-issue";
import { gitlabMrKind } from "./gitlab-mr";
import { TRIGGER_KINDS } from "./index";
import { mailKind } from "./mail";
import type { MailReader } from "./mail/reader";
import { textReader } from "./mail/reader";
import { readOnce } from "./read";

const NOW = new Date(2026, 11, 9, 12, 0);
const ctx = () => ({ now: NOW, signal: new AbortController().signal });

function def(kind: TriggerKind, target: string, on: string, arg?: string): TriggerDef {
    return { id: "r1", kind: kind.id, target, on, ...(arg !== undefined ? { arg } : {}), effect: "ready", addedTs: "" };
}

async function target(kind: TriggerKind, input: string): Promise<string> {
    expect(kind.accepts(input)).toBe(true);
    const normalized = await kind.normalize(input);

    if (!normalized.ok) {
        throw new Error(normalized.error);
    }

    return normalized.target;
}

describe("the trigger kinds", () => {
    test("each row's key is its kind's id, and the first kind that accepts an input is the right one", () => {
        for (const [key, kind] of Object.entries(TRIGGER_KINDS)) {
            expect(kind.id).toBe(key);
        }

        const pick = (input: string) => Object.values(TRIGGER_KINDS).find((kind) => kind.accepts(input))?.id;
        expect(pick("https://gitlab.example.com/group/sub/proj/-/merge_requests/17")).toBe("gitlab-mr");
        expect(pick("group/sub/proj!17")).toBe("gitlab-mr");
        expect(pick("https://github.com/owner/repo/pull/42")).toBe("github-pr");
        expect(pick("owner/repo#42")).toBe("github-pr");
        expect(pick("https://github.com/owner/repo/issues/42")).toBe("github-issue");
        expect(pick("https://gitlab.example.com/group/proj/-/work_items/17")).toBe("gitlab-issue");
        expect(pick("305949")).toBe("ado-item");
        expect(pick("message://%3Cab%2F1@example.org%3E")).toBe("mail");
        expect(pick("2026-12-15")).toBe("date");
        expect(pick("2026-12-15T09:00")).toBe("date");
        expect(pick("next tuesday")).toBeUndefined();
    });

    test("normalize stores a web URL for a forge and the local day for a date", async () => {
        const gitlab = gitlabMrKind({
            host: () => "https://gitlab.example.com",
            mr: async () => ({ state: "opened", sha: "a", pipeline: null }),
            approvals: async () => ({ approved: false, approvedBy: [] }),
            reviewersAsked: async () => [],
        });
        const github = githubPrKind({
            pr: async () => ({
                state: "OPEN",
                headRefOid: "a",
                reviewDecision: "",
                latestReviews: [],
                reviewRequests: [],
                ci: null,
            }),
        });
        const ado = adoItemKind({
            config: () => ({ org: "https://dev.azure.com/org", project: "My Project" }),
            facts: async () => ({ state: "New", category: "Proposed" }),
        });

        expect(await target(gitlab, "https://gitlab.example.com/group/sub/proj/-/merge_requests/17/diffs")).toBe(
            "https://gitlab.example.com/group/sub/proj/-/merge_requests/17"
        );
        expect(await target(gitlab, "group/sub/proj!17")).toBe(
            "https://gitlab.example.com/group/sub/proj/-/merge_requests/17"
        );
        expect(await target(github, "https://github.com/owner/repo/pull/42")).toBe(
            "https://github.com/owner/repo/pull/42"
        );
        expect(await target(github, "owner/repo#42")).toBe("https://github.com/owner/repo/pull/42");
        expect(await target(ado, "https://dev.azure.com/org/Project/_workitems/edit/305949")).toBe(
            "https://dev.azure.com/org/Project/_workitems/edit/305949"
        );
        expect(await target(ado, "https://org.visualstudio.com/Project/_workitems/edit/305949")).toBe(
            "https://dev.azure.com/org/Project/_workitems/edit/305949"
        );
        expect(await target(ado, "305949")).toBe("https://dev.azure.com/org/My%20Project/_workitems/edit/305949");
        expect(await target(dateKind, "2026-12-15")).toBe("2026-12-15");
        expect(await target(dateKind, "2026-12-15T09:00")).toBe("2026-12-15T09:00");

        const noConfig = adoItemKind({
            config: () => null,
            facts: async () => ({ state: "New", category: "Proposed" }),
        });
        const missing = await noConfig.normalize("305949");
        expect(missing.ok ? "" : missing.error).toStartWith("ADO_CONFIG_MISSING");
        expect((await dateKind.normalize("2026-02-30")).ok).toBe(false);
    });

    test("observe: merged fires at once, new-commit only after the head moves, approved with an arg only for that user", async () => {
        let state = "OPEN";
        let sha = "aaaaaaaa1";
        let reviews: GitHubPrView["latestReviews"] = [{ login: "bob", state: "APPROVED" }];
        let reads = 0;
        const github = () =>
            githubPrKind({
                pr: async () => {
                    reads++;
                    return {
                        state,
                        headRefOid: sha,
                        reviewDecision: "",
                        latestReviews: reviews,
                        reviewRequests: [],
                        ci: null,
                    };
                },
            });
        const url = "https://github.com/owner/repo/pull/42";

        const commit = def(github(), url, "new-commit");
        const first = await github().observe(commit, null, ctx());
        expect(first).toMatchObject({ ok: true, fired: null });
        const snapshot = first.ok ? first.snapshot : null;
        expect(await github().observe(commit, snapshot, ctx())).toMatchObject({ fired: null });
        sha = "bbbbbbbb2";
        expect(await github().observe(commit, snapshot, ctx())).toMatchObject({
            fired: { event: "new-commit", text: "owner/repo#42 got a new commit bbbbbbbb" },
        });

        const forAlice = def(github(), url, "approved", "alice");
        expect(await github().observe(forAlice, null, ctx())).toMatchObject({ fired: null });
        expect(await github().observe(def(github(), url, "approved"), null, ctx())).toMatchObject({
            fired: { text: "owner/repo#42 was approved by bob" },
        });
        reviews = [...reviews, { login: "Alice", state: "APPROVED" }];
        expect(await github().observe(forAlice, null, ctx())).toMatchObject({
            fired: { text: "owner/repo#42 was approved by Alice" },
        });

        // Without a user the review as a whole decides; one approval counts only where the repository requires none.
        const approvedOn = (reviewDecision: string, latestReviews: GitHubPrView["latestReviews"]) => {
            const kind = githubPrKind({
                pr: async () => ({
                    state: "OPEN",
                    headRefOid: sha,
                    reviewDecision,
                    latestReviews,
                    reviewRequests: [],
                    ci: null,
                }),
            });
            return kind.observe(def(kind, url, "approved"), null, ctx());
        };
        const bob = { login: "bob", state: "APPROVED" };
        expect(await approvedOn("REVIEW_REQUIRED", [bob])).toMatchObject({ fired: null });
        expect(await approvedOn("", [bob, { login: "carol", state: "CHANGES_REQUESTED" }])).toMatchObject({
            fired: null,
        });
        expect(await approvedOn("APPROVED", [bob])).toMatchObject({
            fired: { text: "owner/repo#42 was approved by bob" },
        });
        expect(await approvedOn("APPROVED", [])).toMatchObject({
            fired: { text: "owner/repo#42 was approved by its reviewers" },
        });

        state = "MERGED";
        expect(await github().observe(def(github(), url, "merged"), null, ctx())).toMatchObject({
            fired: { event: "merged", text: "owner/repo#42 was merged" },
        });

        const shared = github();
        reads = 0;
        await Promise.all([
            shared.observe(commit, null, ctx()),
            shared.observe(def(shared, url, "merged"), null, ctx()),
        ]);
        expect(reads).toBe(1);
    });

    test("observe: a GitLab MR counts only a person's approval, and an ADO item fires on its state", async () => {
        const gitlab = gitlabMrKind({
            host: () => "https://gitlab.example.com",
            mr: async () => ({ state: "merged", sha: "c", pipeline: null }),
            approvals: async () => ({ approved: true, approvedBy: [] }),
            reviewersAsked: async () => [],
        });
        const mr = "https://gitlab.example.com/group/proj/-/merge_requests/17";
        expect(await gitlab.observe(def(gitlab, mr, "approved"), null, ctx())).toMatchObject({ fired: null });
        // Without a user the MR's own rules must be met: one approval of two required waits.
        const approvedBy = (approved: boolean, approvedBy: string[]) => {
            const kind = gitlabMrKind({
                host: () => "https://gitlab.example.com",
                mr: async () => ({ state: "opened", sha: "c", pipeline: null }),
                approvals: async () => ({ approved, approvedBy }),
                reviewersAsked: async () => [],
            });
            return kind.observe(def(kind, mr, "approved"), null, ctx());
        };
        expect(await approvedBy(false, ["bob"])).toMatchObject({ fired: null });
        expect(await approvedBy(true, ["bob", "carol"])).toMatchObject({
            fired: { text: "group/proj!17 was approved by bob, carol" },
        });
        expect(await gitlab.observe(def(gitlab, mr, "merged"), null, ctx())).toMatchObject({
            fired: { text: "group/proj!17 was merged" },
        });

        const ado = adoItemKind({
            config: () => null,
            facts: async () => ({ state: "Resolved", category: "Resolved" }),
        });
        const item = "https://dev.azure.com/org/Project/_workitems/edit/305949";
        expect(await ado.observe(def(ado, item, "state-changed"), null, ctx())).toMatchObject({
            snapshot: "Resolved",
            fired: null,
        });
        expect(await ado.observe(def(ado, item, "state-changed"), "Active", ctx())).toMatchObject({
            fired: { text: "#305949 moved from Active to Resolved" },
        });
        expect(await ado.observe(def(ado, item, "state-is", "resolved"), null, ctx())).toMatchObject({
            fired: { text: "#305949 is Resolved" },
        });
        expect(await ado.observe(def(ado, item, "state-is", "Closed"), null, ctx())).toMatchObject({ fired: null });

        // closed (w_4jahsc0v): the first event, so block and trigger without --on wait for the item to be done.
        expect(ado.events[0]?.id).toBe("closed");
        expect(await ado.observe(def(ado, item, "closed"), null, ctx())).toMatchObject({ fired: null });
        const closedBy = async (facts: AdoItemFacts) => {
            const kind = adoItemKind({ config: () => null, facts: async () => facts });
            return kind.observe(def(kind, item, "closed"), "Active", ctx());
        };
        expect(await closedBy({ state: "Done", category: "Completed" })).toMatchObject({
            snapshot: "Done",
            fired: { event: "closed", text: "#305949 is Done" },
        });
        expect(await closedBy({ state: "Removed", category: "Removed" })).toMatchObject({ fired: { event: "closed" } });
        expect(await closedBy({ state: "Closed", category: null })).toMatchObject({
            fired: { text: "#305949 is Closed" },
        });
        // A process that files a state named Closed under Resolved: the category wins over the name.
        expect(await closedBy({ state: "Closed", category: "Resolved" })).toMatchObject({ fired: null });
    });

    test("observe: pipeline-passed and pipeline-failed fire on the head's CI result, and a running one waits", async () => {
        let ci: GitHubPrView["ci"] = "running";
        const github = githubPrKind({
            pr: async () => ({
                state: "OPEN",
                headRefOid: "dddddddd4",
                reviewDecision: "",
                latestReviews: [],
                reviewRequests: [],
                ci,
            }),
        });
        const pr = "https://github.com/owner/repo/pull/42";
        const passed = def(github, pr, "pipeline-passed");
        const failed = def(github, pr, "pipeline-failed");
        expect(github.events.map((event) => event.id)).toContain("pipeline-passed");
        expect(await github.observe(passed, null, ctx())).toMatchObject({ ok: true, fired: null });
        expect(await github.observe(failed, null, ctx())).toMatchObject({ ok: true, fired: null });

        ci = "success";
        const fresh = githubPrKind({
            pr: async () => ({
                state: "OPEN",
                headRefOid: "dddddddd4",
                reviewDecision: "",
                latestReviews: [],
                reviewRequests: [],
                ci,
            }),
        });
        expect(await fresh.observe(passed, null, ctx())).toMatchObject({
            fired: { event: "pipeline-passed", text: "owner/repo#42's pipeline passed on dddddddd" },
        });
        expect(await fresh.observe(failed, null, ctx())).toMatchObject({ fired: null });

        let pipeline: string | null = "canceled";
        const gitlab = () =>
            gitlabMrKind({
                host: () => "https://gitlab.example.com",
                mr: async () => ({ state: "opened", sha: "eeeeeeee5", pipeline }),
                approvals: async () => ({ approved: false, approvedBy: [] }),
                reviewersAsked: async () => [],
            });
        const mr = "https://gitlab.example.com/group/proj/-/merge_requests/17";
        expect(await gitlab().observe(def(gitlab(), mr, "pipeline-failed"), null, ctx())).toMatchObject({
            fired: { event: "pipeline-failed", text: "group/proj!17's pipeline failed on eeeeeeee" },
        });
        pipeline = null;
        expect(await gitlab().observe(def(gitlab(), mr, "pipeline-passed"), null, ctx())).toMatchObject({
            fired: null,
        });
        pipeline = "skipped";
        expect(await gitlab().observe(def(gitlab(), mr, "pipeline-passed"), null, ctx())).toMatchObject({
            fired: { text: "group/proj!17's pipeline passed on eeeeeeee" },
        });
    });

    test("observe: a review is done when nobody waits for it any more, also after a merge or a close", async () => {
        const url = "https://github.com/owner/repo/pull/42";
        const github = (state: string, reviewRequests: string[], user?: string) => {
            const view = { state, headRefOid: "a", reviewDecision: "", latestReviews: [], reviewRequests, ci: null };
            const kind = githubPrKind({ pr: async () => view });
            return kind.observe(def(kind, url, "review-done", user), null, ctx());
        };
        expect(await github("OPEN", ["Alice", "bob"], "alice")).toMatchObject({ fired: null });
        expect(await github("OPEN", ["bob"], "alice")).toMatchObject({
            fired: { text: "owner/repo#42 waits for no review by alice any more" },
        });
        expect(await github("OPEN", ["web team"])).toMatchObject({ fired: null });
        expect(await github("OPEN", [])).toMatchObject({ fired: { event: "review-done" } });
        expect(await github("MERGED", ["alice"], "alice")).toMatchObject({
            fired: { text: "owner/repo#42 was merged" },
        });

        const gitlab = (state: string, on: string, asked: string[]) => {
            const kind = gitlabMrKind({
                host: () => "https://gitlab.example.com",
                mr: async () => ({ state, sha: "a", pipeline: null }),
                approvals: async () => ({ approved: false, approvedBy: [] }),
                reviewersAsked: async () => asked,
            });
            const target = "https://gitlab.example.com/group/proj/-/merge_requests/17";
            return kind.observe(def(kind, target, on, on === "ended" ? undefined : "alice"), null, ctx());
        };
        expect(await gitlab("opened", "review-done", ["alice"])).toMatchObject({ fired: null });
        expect(await gitlab("opened", "review-done", ["bob"])).toMatchObject({ fired: { event: "review-done" } });
        expect(await gitlab("opened", "ended", [])).toMatchObject({ fired: null });
        expect(await gitlab("closed", "ended", [])).toMatchObject({
            fired: { text: "group/proj!17 was closed without a merge" },
        });
    });

    test("observe: an issue fires when it is closed, and says when it was not planned", async () => {
        const url = "https://github.com/owner/repo/issues/42";
        const github = (state: string, state_reason: string | null) => {
            const kind = githubIssueKind(async () => ({ state, state_reason }));
            return kind.observe(def(kind, url, "closed"), null, ctx());
        };
        expect(await github("open", "reopened")).toMatchObject({ ok: true, fired: null });
        expect(await github("closed", "completed")).toMatchObject({ fired: { text: "owner/repo#42 was closed" } });
        expect(await github("closed", "not_planned")).toMatchObject({
            fired: { text: "owner/repo#42 was closed as not planned" },
        });
        const gitlab = gitlabIssueKind(async () => ({ state: "closed" }));
        const page = await target(gitlab, "https://gitlab.example.com/group/sub/proj/-/work_items/17#note_1");
        expect(page).toBe("https://gitlab.example.com/group/sub/proj/-/issues/17");
        expect(await gitlab.observe(def(gitlab, page, "closed"), null, ctx())).toMatchObject({
            fired: { text: "group/sub/proj#17 was closed" },
        });
    });

    test("observe: a mail fires when the owner answered it, and a mail that is gone proves nothing", async () => {
        let closed = 0;
        const asked: unknown[] = [];
        const answers = (answer: ReturnType<MailReader["answer"]>) =>
            mailKind(
                async () => ({
                    accounts: async () => new Map([["ACC-1", "me@example.com"]]),
                    sentFrom: async () => ["hello@example.com"],
                    waiting: () => ({ mails: [], end: null, more: false }),
                    incoming: () => ({ mails: [], skipped: {}, end: null, more: false }),
                    sent: () => expect.unreachable(),
                    reply: () => expect.unreachable(),
                    texts: async () => new Map(),
                    answer: (own, id) => {
                        asked.push([own, id]);
                        return answer;
                    },
                    close: () => closed++,
                }),
                () => ["Alias@example.com"]
            );
        const observe = async (answer: ReturnType<MailReader["answer"]>) => {
            const kind = answers(answer);
            const address = await target(kind, "message:%3Cab%2F1@example.org%3E");
            expect(address).toBe("message://%3Cab%2F1@example.org%3E");
            return kind.observe(def(kind, address, "answered"), null, ctx());
        };
        expect(await observe({ state: "waiting" })).toEqual({ ok: true, snapshot: "waiting", fired: null });
        expect(await observe({ state: "gone" })).toEqual({ ok: true, snapshot: "gone", fired: null });
        const at = new Date(2026, 11, 30, 9).getTime() / 1000;
        expect(await observe({ state: "answered", at })).toMatchObject({
            fired: { event: "answered", text: "you answered the mail on 2026-12-30" },
        });
        expect(await observe({ state: "answered", at: null })).toMatchObject({
            fired: { text: "you answered the mail" },
        });
        expect(asked[0]).toEqual([["me@example.com", "hello@example.com", "alias@example.com"], "ab/1@example.org"]);
        expect(closed).toBe(4);
    });

    test("mail texts: a mail stored after the walk over the files is found by one more walk in a read", async () => {
        let walks = 0;
        const stored = new Set([1]);
        const read = textReader(async () => {
            walks++;
            const known = new Set(stored);
            return {
                getEmlxPath: (rowid: number) => (known.has(rowid) ? `/mail/${rowid}` : null),
                parseEmlxFile: async (path: string) => `text of ${path}`,
            };
        });
        expect([...(await read([1, 2, 3])).keys()]).toEqual([1]);
        expect(walks).toBe(1);
        stored.add(2);
        expect([...(await read([1, 2, 3])).keys()]).toEqual([1, 2]);
        expect(walks).toBe(2);
    });

    test("observe: a date fires from its local moment on, and a read stops when the run's signal aborts", async () => {
        expect(await dateKind.observe(def(dateKind, "2026-12-09T12:00", "reached"), null, ctx())).toMatchObject({
            fired: { text: "2026-12-09 12:00 was reached" },
        });
        expect(await dateKind.observe(def(dateKind, "2026-12-10", "reached"), null, ctx())).toMatchObject({
            fired: null,
        });

        const stalled = githubPrKind({ pr: () => new Promise<never>(() => undefined) });
        const controller = new AbortController();
        const pending = stalled.observe(def(stalled, "https://github.com/owner/repo/pull/1", "merged"), null, {
            now: NOW,
            signal: controller.signal,
        });
        controller.abort();
        await expect(pending).rejects.toThrow("too long");
    });

    test("a day whose midnight a clock change skips starts at its first moment; a skipped time stays refused", async () => {
        const zone = process.env.TZ;
        // Chile moved its clocks from 00:00 to 01:00 on 2022-09-11.
        process.env.TZ = "America/Santiago";

        try {
            expect(await dateKind.normalize("2022-09-11")).toMatchObject({ ok: true, target: "2022-09-11" });
            const at = (now: Date) => dateKind.observe(def(dateKind, "2022-09-11", "reached"), null, { ...ctx(), now });
            expect(await at(new Date(2022, 8, 10, 23, 30))).toMatchObject({ ok: true, fired: null });
            expect(await at(new Date(2022, 8, 11, 1, 0))).toMatchObject({ fired: { event: "reached" } });
            expect(await dateKind.normalize("2022-09-11T00:30")).toMatchObject({ ok: false });
        } finally {
            if (zone === undefined) {
                delete process.env.TZ;
            } else {
                process.env.TZ = zone;
            }
        }
    });

    test("readOnce drops a read whose signal aborted first, and keeps a settled one", async () => {
        let reads = 0;
        const once = readOnce<number>(1_000);
        const stalled = new AbortController();
        void once("a", () => new Promise<number>(() => reads++), stalled.signal);
        stalled.abort();
        await once("a", async () => ++reads);
        expect(reads).toBe(2);

        const done = new AbortController();
        await once("b", async () => ++reads, done.signal);
        done.abort();
        await once("b", async () => ++reads);
        expect(reads).toBe(3);
    });
});
