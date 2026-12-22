import { beforeEach, describe, expect, test } from "bun:test";
import { auditThreads } from "./audit";
import type { RoundIO } from "./io";
import type { LedgerEntry } from "./ledger";
import { type PostRoundArgs, postRound, postSummary } from "./post";
import { DEFERRAL_MARK, type ReplyItem } from "./reply-file";
import { readPullThreads } from "./threads";

interface FakeThread {
    id: string;
    resolved: boolean;
    opener: { login: string; __typename: string };
    replies: Array<{
        id?: string;
        author: { login: string; __typename: string };
        body: string;
        state: string;
        publishedAt?: string;
    }>;
}

const me = { login: "work", __typename: "User" };
const lintBot = { login: "some-linter", __typename: "Bot" };
const crBot = { login: "coderabbitai", __typename: "Bot" };

function thread(id: string, opener = lintBot, replies: Array<[typeof me, string]> = []): FakeThread {
    return {
        id,
        resolved: false,
        opener,
        replies: replies.map(([author, body]) => ({ author, body, state: "SUBMITTED" })),
    };
}

/** The last 20 comments before `end`, the opening one being comment 0. */
function page(t: FakeThread, end: number) {
    const all = [{ id: "C_open", author: t.opener, body: "finding", state: "SUBMITTED" }, ...t.replies];
    const start = Math.max(0, end - 20);
    return {
        pageInfo: { hasPreviousPage: start > 0, startCursor: String(start) },
        nodes: all.slice(start, end),
    };
}

/** A GitHub that holds threads, one pending review and issue comments, and records every request. */
function fakeGithub(threads: FakeThread[]) {
    const calls: string[] = [];
    const comments: Array<{ body: string; url: string; viewerDidAuthor: boolean }> = [];
    // drafts live in their thread as PENDING comments, as GitHub shows them to their author
    let pending: { id: string; body: string } | undefined;
    let submitFails = false;
    let lastDraft = 0;
    const draftsOf = () => threads.flatMap((t) => t.replies.filter((r) => r.state === "PENDING"));
    let ledger: Record<string, LedgerEntry> = {};
    let ledgerFails = false;
    const slept: number[] = [];

    const graphql = async <T>(query: string, variables: Record<string, unknown>): Promise<T> => {
        const operation = query.match(/(?:query|mutation) (\w+)/)?.[1] ?? (query.includes("PENDING") ? "facts" : "");
        const aliases = Object.keys(variables).filter((key) => /^threadId\d+$/.test(key));
        const answer = (value: unknown) => value as T;

        if (query.includes("states: PENDING")) {
            calls.push("facts");
            return answer({
                viewer: me,
                repository: {
                    pullRequest: {
                        id: "PR_1",
                        headRefOid: "abc",
                        reviews: { nodes: pending ? [{ id: pending.id, author: me }] : [] },
                    },
                },
            });
        }

        if (query.includes("addPullRequestReview(")) {
            calls.push("startReview");
            pending = { id: "R_1", body: "" };
            return answer({ addPullRequestReview: { pullRequestReview: { id: "R_1" } } });
        }

        if (query.includes("submitPullRequestReview")) {
            calls.push("submit");

            if (submitFails) {
                throw new Error("submit refused");
            }

            for (const draft of draftsOf()) {
                draft.state = "SUBMITTED";
            }

            pending = undefined;
            return answer({ submitPullRequestReview: { pullRequestReview: { url: "rev" } } });
        }

        calls.push(operation);

        if (operation === "roundThreads") {
            return answer({
                viewer: me,
                repository: {
                    pullRequest: {
                        reviewThreads: {
                            pageInfo: { hasNextPage: false, endCursor: null },
                            nodes: threads.map((t) => ({
                                id: t.id,
                                isResolved: t.resolved,
                                path: "src/a.ts",
                                line: 1,
                                opener: { totalCount: t.replies.length + 1, nodes: [{ author: t.opener }] },
                                recent: page(t, t.replies.length + 1),
                            })),
                        },
                    },
                },
            });
        }

        if (operation === "roundOlderComments") {
            const found = threads.find((t) => t.id === variables.id);
            return answer({ node: found ? { comments: page(found, Number(variables.before)) } : null });
        }

        if (operation === "pendingDrafts") {
            const nodes = draftsOf().map((r) => ({ id: r.id, url: "u", body: r.body }));
            return answer({ node: { body: pending?.body ?? "", comments: { totalCount: nodes.length, nodes } } });
        }

        if (operation === "replyToThreads") {
            return answer(
                Object.fromEntries(
                    aliases.map((key, i) => {
                        const id = `C_${++lastDraft}`;
                        threads
                            .find((t) => t.id === variables[key])
                            ?.replies.push({ id, author: me, body: String(variables[`body${i}`]), state: "PENDING" });
                        return [`a${i}`, { comment: { id, url: "u" } }];
                    })
                )
            );
        }

        if (operation === "resolveThreads") {
            return answer(
                Object.fromEntries(
                    aliases.map((key, i) => {
                        const found = threads.find((t) => t.id === variables[key]);

                        if (found) {
                            found.resolved = true;
                        }

                        return [`a${i}`, { thread: { isResolved: true } }];
                    })
                )
            );
        }

        if (query.includes("reviewComments")) {
            return answer({ node: { comments: { totalCount: 0, nodes: [] } } });
        }

        if (operation === "roundSummaries") {
            return answer({
                repository: {
                    pullRequest: {
                        id: "PR_1",
                        comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: comments },
                    },
                },
            });
        }

        if (operation === "addRoundSummary") {
            comments.push({ body: String(variables.body), url: "c1", viewerDidAuthor: true });
            return answer({ addComment: { commentEdge: { node: { url: "c1" } } } });
        }

        throw new Error(`unexpected request: ${query.slice(0, 80)}`);
    };

    const io: RoundIO = {
        client: { graphql },
        ledger: {
            read: () => ({ ...ledger }),
            write: async (entries) => {
                if (ledgerFails) {
                    throw new Error("the process died");
                }

                ledger = { ...ledger, ...entries };
            },
        },
        now: () => 1_000_000,
        sleep: async (ms) => {
            slept.push(ms);
        },
    };

    return {
        io,
        calls,
        comments,
        slept,
        replies: (id: string) => threads.find((t) => t.id === id)?.replies.map((r) => r.body) ?? [],
        resolved: () => threads.filter((t) => t.resolved).map((t) => t.id),
        killAtLedgerWrite: () => {
            ledgerFails = true;
        },
        restart: () => {
            ledgerFails = false;
            submitFails = false;
        },
        failSubmit: () => {
            submitFails = true;
        },
        draftByHand: (threadId: string, body: string) => {
            threads.find((t) => t.id === threadId)?.replies.push({ id: "C_hand", author: me, body, state: "PENDING" });
        },
        write: (threadId: string, author: typeof me, body: string) => {
            const found = threads.find((t) => t.id === threadId);
            found?.replies.push({ author, body, state: "SUBMITTED" });

            if (found) {
                found.resolved = false;
            }
        },
    };
}

const item = (id: string, over: Partial<ReplyItem> = {}): ReplyItem => ({
    threadId: id,
    reviewer: "some-linter",
    where: `${id}.ts:1`,
    title: "t",
    context: "c",
    severity: "major",
    verdict: "fixed",
    commits: ["abc1234"],
    howFixed: "h",
    confidence: 90,
    reply: "Fixed in abc1234.",
    ...over,
});

const args = (items: ReplyItem[], over: Partial<PostRoundArgs> = {}): PostRoundArgs => ({
    repo: "acme/web",
    replies: { pr: 7, round: 1, model: "Model A", intro: "i", items },
    phase: "final",
    resolve: true,
    ...over,
});

const mutations = (calls: string[]) =>
    calls.filter((call) => /replyToThreads|resolveThreads|submit|startReview/.test(call));

describe("postRound", () => {
    let github: ReturnType<typeof fakeGithub>;
    beforeEach(() => {
        github = fakeGithub([thread("PRRT_a"), thread("PRRT_b")]);
    });

    test("posts one review, waits, resolves in one request, and a second run only reads", async () => {
        const run = args([item("PRRT_a"), item("PRRT_b")]);
        const result = await postRound(run, github.io);

        expect(result).toMatchObject({ posted: ["PRRT_a", "PRRT_b"], resolved: ["PRRT_a", "PRRT_b"], failed: [] });
        expect(github.slept).toEqual([60_000]);
        expect(github.calls).toEqual([
            "roundThreads",
            "facts",
            "startReview",
            "replyToThreads",
            "reviewComments",
            "submit",
            "roundThreads",
            "resolveThreads",
        ]);

        github.calls.length = 0;
        const again = await postRound(run, github.io);

        expect(again.alreadyAnswered).toEqual(["PRRT_a", "PRRT_b"]);
        expect(github.calls).toEqual(["roundThreads"]);
    });

    test("a thread another tool already answered gets no second reply", async () => {
        github = fakeGithub([
            thread("PRRT_named", lintBot, [[me, "Round 2 update: fixed in abc1234def."]]),
            thread("PRRT_thanked", lintBot, [
                [me, "Fixed in abc1234."],
                [lintBot, "Thanks!"],
            ]),
            thread("PRRT_worded", lintBot, [[me, "We keep it, see the docs."]]),
        ]);

        const result = await postRound(
            args([
                item("PRRT_named", { reply: "Done." }),
                item("PRRT_thanked"),
                item("PRRT_worded", { verdict: "rejected", commits: [], reply: "By design." }),
            ]),
            github.io
        );

        expect(result.posted).toEqual([]);
        expect(result.alreadyAnswered).toEqual(["PRRT_named", "PRRT_thanked", "PRRT_worded"]);
        expect(mutations(github.calls)).toEqual(["resolveThreads"]);
        expect(result.resolved).toEqual(["PRRT_named"]);
    });

    test("dying between the post and the ledger write posts nothing twice", async () => {
        github.killAtLedgerWrite();
        await expect(postRound(args([item("PRRT_a")]), github.io)).rejects.toThrow("the process died");
        github.restart();
        github.calls.length = 0;

        const second = await postRound(args([item("PRRT_a")]), github.io);

        expect(second.posted).toEqual([]);
        expect(second.alreadyAnswered).toEqual(["PRRT_a"]);
        expect(github.replies("PRRT_a")).toEqual(["Fixed in abc1234."]);
        expect(second.resolved).toEqual(["PRRT_a"]);
    });

    test("a changed verdict is told again", async () => {
        const deferred = item("PRRT_a", { verdict: "deferred", reason: "r", commits: [], reply: "Later." });
        await postRound(args([deferred]), github.io);

        const fixed = await postRound(args([item("PRRT_a")]), github.io);

        expect(fixed.posted).toEqual(["PRRT_a"]);
        expect(github.replies("PRRT_a")).toHaveLength(2);
        expect(fixed.resolved).toEqual(["PRRT_a"]);
    });

    test("a person's thread, a refusal and a deferral are never resolved", async () => {
        const person = { login: "carol", __typename: "User" };
        github = fakeGithub([thread("PRRT_person", person), thread("PRRT_no"), thread("PRRT_later")]);

        const result = await postRound(
            args([
                item("PRRT_person"),
                item("PRRT_no", { verdict: "rejected", commits: [], reply: "No." }),
                item("PRRT_later", { verdict: "belongs-elsewhere", commits: [], reply: "Other PR." }),
            ]),
            github.io
        );

        expect(result.posted).toHaveLength(3);
        expect(result.resolved).toEqual([]);
        expect(result.leftOpen.map((row) => row.threadId).sort()).toEqual(["PRRT_later", "PRRT_no", "PRRT_person"]);
    });

    test("the round phase resolves a silent thread unanswered and holds the other bots", async () => {
        github = fakeGithub([thread("PRRT_cr", crBot), thread("PRRT_lint")]);

        const result = await postRound(
            args([item("PRRT_cr", { severity: "low" }), item("PRRT_lint")], { phase: "round" }),
            github.io
        );

        expect(result).toMatchObject({ posted: [], resolved: ["PRRT_cr"] });
        expect(result.leftOpen).toEqual([
            { threadId: "PRRT_lint", where: "PRRT_lint.ts:1", why: "held until the final phase" },
        ]);
    });

    test("a dry run writes nothing and says what it would do", async () => {
        const result = await postRound(args([item("PRRT_a")], { dryRun: true }), github.io);

        expect(result).toMatchObject({ posted: ["PRRT_a"], resolved: ["PRRT_a"] });
        expect(mutations(github.calls)).toEqual([]);
        expect(github.slept).toEqual([]);
    });

    test("an unknown thread and a session ref are failures, not silence", async () => {
        const result = await postRound(
            args([item("PRRT_gone"), item("x", { threadId: undefined, ref: "t3" })]),
            github.io
        );

        expect(result.failed.map((row) => row.threadId)).toEqual(["t3", "PRRT_gone"]);
    });
});

describe("postRound after things changed", () => {
    const deferred = item("PRRT_a", {
        verdict: "deferred",
        reason: "r",
        commits: [],
        reply: "Later, see abc1234.",
    });

    test("a commit named by the deferral does not stand for the later fix", async () => {
        const github = fakeGithub([thread("PRRT_a")]);
        await postRound(args([deferred]), github.io);

        const fixed = await postRound(args([item("PRRT_a")]), github.io);

        expect(fixed.posted).toEqual(["PRRT_a"]);

        // the same without a ledger: the hidden deferral mark alone tells
        const other = fakeGithub([thread("PRRT_a", lintBot, [[me, `Later, see abc1234.\n\n${DEFERRAL_MARK}`]])]);
        expect((await postRound(args([item("PRRT_a")]), other.io)).posted).toEqual(["PRRT_a"]);
    });

    test("a fix answered with the words of its deferral is posted, and the same deferral is not posted twice", async () => {
        const github = fakeGithub([thread("PRRT_a")]);
        await postRound(args([deferred]), github.io);

        expect((await postRound(args([deferred]), github.io)).posted).toEqual([]);
        expect((await postRound(args([item("PRRT_a", { reply: deferred.reply })]), github.io)).posted).toEqual([
            "PRRT_a",
        ]);
    });

    test("a resolved thread that was reopened is left open, not reported done", async () => {
        const github = fakeGithub([thread("PRRT_a")]);
        const run = args([item("PRRT_a")]);
        await postRound(run, github.io);
        github.write("PRRT_a", lintBot, "Still broken.");

        const again = await postRound(run, github.io);

        expect(again).toMatchObject({ posted: [], resolved: [], alreadyAnswered: [] });
        expect(again.leftOpen[0]?.why).toContain("Still broken.");
    });

    test("a rerun with an empty ledger still lets the reply show before it resolves", async () => {
        const github = fakeGithub([thread("PRRT_a")]);
        github.killAtLedgerWrite();
        await expect(postRound(args([item("PRRT_a")]), github.io)).rejects.toThrow("the process died");
        github.restart();

        const again = await postRound(args([item("PRRT_a")]), github.io);

        expect(again.resolved).toEqual(["PRRT_a"]);
        expect(github.slept).toEqual([60_000]);
    });

    test("two items that name one thread post nothing", async () => {
        const github = fakeGithub([thread("PRRT_a")]);
        const run = args([item("PRRT_a", { ref: "t1" }), item("PRRT_a", { ref: "other", reply: "No." })]);

        await expect(postRound(run, github.io)).rejects.toThrow("name the same thread");
        expect(github.calls).toEqual([]);
    });

    test("a long run of drafts does not hide the submitted reply before it", async () => {
        const github = fakeGithub([thread("PRRT_a", lintBot, [[me, "Fixed."]])]);

        for (let i = 0; i < 20; i++) {
            github.draftByHand("PRRT_a", `draft ${i}`);
        }

        const read = await readPullThreads(github.io.client, { repo: "acme/web", pr: 7 });

        expect(auditThreads(read).answered).toBe(1);
        expect(read.threads.get("PRRT_a")?.replies.map((reply) => reply.body)).toEqual(["Fixed."]);
    });

    test("a rerun finishes the review whose submit failed, without a second reply", async () => {
        const github = fakeGithub([thread("PRRT_a"), thread("PRRT_b")]);
        const run = args([item("PRRT_a"), item("PRRT_b")]);
        github.failSubmit();
        expect((await postRound(run, github.io)).failed).toHaveLength(2);
        github.restart();
        github.calls.length = 0;

        const again = await postRound(run, github.io);

        expect(again).toMatchObject({ posted: ["PRRT_a", "PRRT_b"], failed: [] });
        expect(github.replies("PRRT_a")).toEqual(["Fixed in abc1234."]);
        expect(mutations(github.calls)).toEqual(["submit", "resolveThreads"]);
    });

    test("a pending review with a draft of anybody else's wording is never published", async () => {
        const github = fakeGithub([thread("PRRT_a"), thread("PRRT_b")]);
        const run = args([item("PRRT_a"), item("PRRT_b")]);
        github.failSubmit();
        await postRound(run, github.io);
        github.restart();
        const reworded = await postRound(args([item("PRRT_a"), item("PRRT_b", { reply: "Other words." })]), github.io);
        expect(reworded.failed).toHaveLength(2);
        github.draftByHand("PRRT_b", "a note to myself");
        github.calls.length = 0;

        const again = await postRound(run, github.io);

        expect(again.failed[0]?.error).toContain("submit or discard it on GitHub first");
        expect(mutations(github.calls)).toEqual([]);
    });
});

describe("postSummary", () => {
    test("posts once per round and part, the hidden marker being the proof", async () => {
        const github = fakeGithub([]);
        const first = await postSummary({ repo: "acme/web", pr: 7, round: 1, body: "# Review fixes" }, github.io);
        const again = await postSummary(
            { repo: "acme/web", pr: 7, round: 1, body: "# Review fixes, later" },
            github.io
        );
        const part = await postSummary({ repo: "acme/web", pr: 7, round: 1, part: "ui", body: "b" }, github.io);

        expect([first.posted, again.posted, part.posted]).toEqual([true, false, true]);
        expect(github.comments).toHaveLength(2);
    });
});

describe("auditThreads", () => {
    test("counts the open threads without our reply", async () => {
        const github = fakeGithub([
            thread("PRRT_done", lintBot, [[me, "Fixed."]]),
            thread("PRRT_open"),
            thread("PRRT_ours", me),
        ]);
        const result = auditThreads(await readPullThreads(github.io.client, { repo: "acme/web", pr: 7 }));

        expect(result).toMatchObject({ total: 3, open: 3, answered: 1 });
        expect(result.unanswered.map((t) => t.id)).toEqual(["PRRT_open", "PRRT_ours"]);
    });
});
