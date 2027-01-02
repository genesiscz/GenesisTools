import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { runAsCaller } from "@genesiscz/utils/agent/runtime";
import { DASHBOARD_ACTOR, executeHandoffActions, getHandoff, launchCwd, listHandoffs, postHandoff } from "./executor";
import { appendHandoffEvents } from "./log-store";
import { openHandoffModel, rebuildHandoffModel } from "./read-model";
import { byFor, freshEnv } from "./test-utils";
import { formatHandoffEvent } from "./watch";

const A = byFor("session-a", "poster-a");
const B = byFor("session-b", "worker-b");
const C = byFor("session-c", "gt-worker");
const NULL1 = byFor(null, "headless-1");
const NULL2 = byFor(null, "headless-2");

describe("handoff_post (§8.1)", () => {
    test("posts with auto ids, paste block, editId; own-session edit without editId", () => {
        const env = freshEnv();
        const res = postHandoff(
            {
                title: "Fix e2e Active-filter semantics",
                tasks: [{ text: "task one" }, { text: "task two", acceptanceCriteria: "e2e green" }],
                target: { sessionName: "gt-worker" },
            },
            env.depsFor(A)
        );

        expect(res.handoff.tasks.map((t) => t.id)).toEqual(["t1", "t2"]);
        expect(res.editId.startsWith("he_")).toBe(true);
        expect(res.paste.id).toBe(res.handoff.id);
        expect(res.paste._agent).toContain(res.handoff.id);
        expect(res.paste.tasks).toBe("0/2");
        expect(res.info.length).toBeGreaterThan(0);

        // Own-session poster verb WITHOUT editId.
        const edit = executeHandoffActions(
            { id: res.handoff.id, actions: [{ action: "add_tasks", tasks: [{ text: "task three" }] }] },
            env.depsFor(A)
        );
        expect(edit.results[0].ok).toBe(true);
        expect(edit.results[0].assignedTaskIds).toEqual(["t3"]);
        expect(edit.handoff.tasks).toHaveLength(3);
    });

    test("the launch link opens in the resolved actor's repo when no actor is injected", () => {
        const env = freshEnv();
        const seen: Array<string | null> = [];
        const accounts: Array<string | null | undefined> = [];
        const link = { url: "https://links.example.test/cmux/claude/run", markdown: "cmux-claude" };

        postHandoff(
            { title: "T", tasks: [{ text: "one" }] },
            {
                base: env.base,
                dbPath: env.dbPath,
                ctx: { cwd: process.cwd() },
                linkFor: () => link,
                mintLaunchLink: (input) => {
                    seen.push(input.cwd);
                    accounts.push(input.account);
                    return link;
                },
            }
        );

        expect(seen).toHaveLength(1);
        expect(typeof seen[0]).toBe("string");
        expect(accounts).toEqual(["auto"]);
    });

    test("a Claude launch link is offered only when Claude may work the handoff", () => {
        const link = { url: "https://links.example.test/cmux/claude/run", markdown: "cmux-claude" };
        const minted = (target?: { agent: string }) => {
            const env = freshEnv();
            let calls = 0;
            const res = postHandoff(
                { title: "T", tasks: [{ text: "one" }], ...(target ? { target } : {}) },
                {
                    ...env.depsFor(A),
                    linkFor: () => link,
                    mintLaunchLink: () => {
                        calls += 1;
                        return link;
                    },
                }
            );
            return { calls, runLink: res.paste.runLink };
        };

        expect(minted()).toEqual({ calls: 1, runLink: link });
        expect(minted({ agent: "claude-code" })).toEqual({ calls: 1, runLink: link });
        expect(minted({ agent: "codex" })).toEqual({ calls: 0, runLink: undefined });
        expect(minted({ agent: "grok" })).toEqual({ calls: 0, runLink: undefined });
    });

    test("a launch from a linked worktree opens in the worktree, not the main checkout", () => {
        expect(launchCwd({ cwd: "/code/app-feat", repoRoot: "/code/app", isWorktree: true })).toBe("/code/app-feat");
        expect(launchCwd({ cwd: "/code/app/src", repoRoot: "/code/app", isWorktree: false })).toBe("/code/app");
        expect(launchCwd({ cwd: null, repoRoot: "/code/app", isWorktree: true })).toBe("/code/app");
    });

    test("rejects empty input with copy-pasteable example", () => {
        const env = freshEnv();
        expect(() => postHandoff({ title: "", tasks: [] }, env.depsFor(A))).toThrow(/handoff_post needs title/);
    });
});

describe("claims (§8.2, §8.3)", () => {
    function posted(env: ReturnType<typeof freshEnv>) {
        return postHandoff(
            {
                title: "T",
                tasks: [{ text: "one" }, { text: "two" }],
                target: { sessionId: "session-c", sessionName: "gt-worker" },
            },
            env.depsFor(A)
        );
    }

    test("explicit claim recorded via explicit; unclaimed get says NOT claimed", () => {
        const env = freshEnv();
        const { handoff } = posted(env);

        const readB = getHandoff({ id: handoff.id }, env.depsFor(B));
        expect(readB.info.join(" ")).toContain("NOT claimed");
        expect(readB.editId).toBeUndefined();

        const claimed = getHandoff({ id: handoff.id, claim: true }, env.depsFor(B));
        expect(claimed.handoff.claimedBy).toHaveLength(1);
        expect(claimed.handoff.claimedBy[0].via).toBe("explicit");
        expect(claimed.handoff.status).toBe("claimed");
    });

    test("target sessionId auto-claims via target-match; co-owning traced individually", () => {
        const env = freshEnv();
        const { handoff } = posted(env);
        getHandoff({ id: handoff.id, claim: true }, env.depsFor(B));

        const readC = getHandoff({ id: handoff.id }, env.depsFor(C));
        expect(readC.info.join(" ")).toContain("Auto-claimed");
        expect(readC.handoff.claimedBy).toHaveLength(2);
        const viaBySession = Object.fromEntries(readC.handoff.claimedBy.map((c) => [c.sessionId, c.via]));
        expect(viaBySession["session-b"]).toBe("explicit");
        expect(viaBySession["session-c"]).toBe("target-match");
    });

    test("repeat claim dedupes with info; unclaim removes only caller; last unclaim → open", () => {
        const env = freshEnv();
        const { handoff } = posted(env);
        getHandoff({ id: handoff.id, claim: true }, env.depsFor(B));
        const again = getHandoff({ id: handoff.id, claim: true }, env.depsFor(B));
        expect(again.info.join(" ")).toContain("Already claimed by you");
        expect(again.handoff.claimedBy).toHaveLength(1);

        const noopUnclaim = getHandoff({ id: handoff.id, unclaim: true }, env.depsFor(A));
        expect(noopUnclaim.info.join(" ")).toContain("nothing to unclaim");

        const released = getHandoff({ id: handoff.id, unclaim: true }, env.depsFor(B));
        expect(released.handoff.claimedBy).toHaveLength(0);
        expect(released.handoff.status).toBe("open");
    });

    test("claim+unclaim together rejected; sessionName target only nudges", () => {
        const env = freshEnv();
        const { handoff } = posted(env);
        expect(() => getHandoff({ id: handoff.id, claim: true, unclaim: true }, env.depsFor(B))).toThrow(/not both/);

        const nameMatch = getHandoff({ id: handoff.id }, env.depsFor(byFor("session-x", "gt-worker")));
        expect(nameMatch.handoff.claimedBy).toHaveLength(0);
        expect(nameMatch.info.join(" ")).toContain("names aren't unique");
    });
});

describe("work loop (§8.4, §8.5)", () => {
    test("check with proof → progress; deny sans reason rejected with example; finish; reopen; undeny", () => {
        const env = freshEnv();
        const { handoff } = postHandoff({ title: "T", tasks: [{ text: "one" }, { text: "two" }] }, env.depsFor(A));
        getHandoff({ id: handoff.id, claim: true }, env.depsFor(B));

        const check = executeHandoffActions(
            {
                id: handoff.id,
                actions: [
                    {
                        action: "check_task",
                        taskId: "t1",
                        proof: { answer: "done, tests green", commitIds: ["abc1234"] },
                    },
                ],
            },
            env.depsFor(B)
        );
        expect(check.results[0].ok).toBe(true);
        expect(check.handoff.tasks[0].checked).toBe(true);
        expect(check.handoff.tasks[0].proof?.commitIds).toEqual(["abc1234"]);

        const list = listHandoffs({}, env.depsFor(A));
        expect(list.handoffs[0].tasks).toBe("1/2");

        // List previews proofs instead of dumping them (grok probe 81442272:
        // a limit:2 list with include tasks returned every proof verbatim).
        const bigProof = executeHandoffActions(
            {
                id: handoff.id,
                actions: [
                    {
                        action: "check_task",
                        taskId: "t1",
                        proof: {
                            answer: "x".repeat(500),
                            context: "long context blob",
                            commitIds: ["c1", "c2", "c3", "c4", "c5", "c6", "c7"],
                        },
                    },
                ],
            },
            env.depsFor(B)
        );
        expect(bigProof.results[0].ok).toBe(true);

        const withTasks = listHandoffs({ include: ["tasks"] }, env.depsFor(A));
        const listedProof = withTasks.handoffs[0].taskList?.[0].proof;
        expect(listedProof?.answer.length).toBeLessThanOrEqual(201);
        expect(listedProof?.answer.endsWith("…")).toBe(true);
        expect(listedProof?.context).toBeUndefined();
        // Long id lists are capped on list too — the stored proof keeps all 7.
        expect(listedProof?.commitIds).toEqual(["c1", "c2", "c3", "c4", "c5"]);
        expect(bigProof.handoff.tasks[0].proof?.commitIds).toHaveLength(7);
        expect(withTasks.info.join(" ")).toContain("handoff_get for the full proof");

        const badDeny = executeHandoffActions(
            { id: handoff.id, actions: [{ action: "deny_task", taskId: "t2" }] },
            env.depsFor(B)
        );
        expect(badDeny.results[0].ok).toBe(false);
        expect(badDeny.results[0].error).toContain('reason: "out of scope');

        const deny = executeHandoffActions(
            { id: handoff.id, actions: [{ action: "deny_task", taskId: "t2", reason: "cannot repro" }] },
            env.depsFor(B)
        );
        expect(deny.results[0].ok).toBe(true);
        expect(deny.handoff.tasks[1].denied).toBe(true);
        expect(deny.info.join(" ")).toContain("finish_handoff");

        const finish = executeHandoffActions({ id: handoff.id, actions: ["finish_handoff"] }, env.depsFor(B));
        expect(finish.results[0].ok).toBe(true);
        expect(finish.handoff.status).toBe("done");
        expect(finish.handoff.finishedTs).toBeDefined();

        const reopen = executeHandoffActions({ id: handoff.id, actions: ["reopen_handoff"] }, env.depsFor(A));
        expect(reopen.results[0].ok).toBe(true);
        expect(reopen.handoff.status).toBe("claimed");
        expect(reopen.handoff.tasks[0].checked).toBe(true);

        const undeny = executeHandoffActions(
            { id: handoff.id, actions: [{ action: "undeny_task", taskId: "t2" }] },
            env.depsFor(B)
        );
        expect(undeny.results[0].ok).toBe(true);
        expect(undeny.handoff.tasks[1].denied).toBe(false);
        expect(undeny.handoff.tasks[1].deniedReason).toBeUndefined();
    });

    test("finish gate lists unresolved ids; force overrides", () => {
        const env = freshEnv();
        const { handoff } = postHandoff({ title: "T", tasks: [{ text: "one" }, { text: "two" }] }, env.depsFor(A));
        getHandoff({ id: handoff.id, claim: true }, env.depsFor(B));

        const gated = executeHandoffActions({ id: handoff.id, actions: ["finish_handoff"] }, env.depsFor(B));
        expect(gated.results[0].ok).toBe(false);
        expect(gated.results[0].error).toContain("t1, t2");

        const forced = executeHandoffActions(
            { id: handoff.id, actions: [{ action: "finish_handoff", force: true }] },
            env.depsFor(B)
        );
        expect(forced.results[0].ok).toBe(true);
        expect(forced.handoff.status).toBe("done");
    });
});

describe("edit safety (§8.6)", () => {
    test("modify_task protected fields ignored + named; deny checked needs force; cancel informs claimers", () => {
        const env = freshEnv();
        const { handoff } = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        getHandoff({ id: handoff.id, claim: true }, env.depsFor(B));
        executeHandoffActions(
            { id: handoff.id, actions: [{ action: "check_task", taskId: "t1", proof: { answer: "ok" } }] },
            env.depsFor(B)
        );

        const modify = executeHandoffActions(
            { id: handoff.id, actions: [{ action: "modify_task", taskId: "t1", text: "renamed", checked: false }] },
            env.depsFor(A)
        );
        expect(modify.results[0].ok).toBe(true);
        expect(modify.results[0].info?.join(" ")).toContain("Protected field ignored: checked");
        expect(modify.handoff.tasks[0].text).toBe("renamed");
        expect(modify.handoff.tasks[0].checked).toBe(true);

        const denyChecked = executeHandoffActions(
            { id: handoff.id, actions: [{ action: "deny_task", taskId: "t1", reason: "nope" }] },
            env.depsFor(B)
        );
        expect(denyChecked.results[0].ok).toBe(false);
        expect(denyChecked.results[0].error).toContain("force: true");

        const forceDeny = executeHandoffActions(
            { id: handoff.id, actions: [{ action: "deny_task", taskId: "t1", reason: "nope", force: true }] },
            env.depsFor(B)
        );
        expect(forceDeny.results[0].ok).toBe(true);
        expect(forceDeny.handoff.tasks[0].proof?.answer).toBe("ok");

        const cancel = executeHandoffActions({ id: handoff.id, actions: ["cancel_handoff"] }, env.depsFor(A));
        expect(cancel.results[0].ok).toBe(true);

        const bNext = executeHandoffActions(
            { id: handoff.id, actions: [{ action: "comment", text: "hi" }] },
            env.depsFor(B)
        );
        expect(bNext.results[0].ok).toBe(false);
        expect(bNext.results[0].error).toContain("Cancelled by the poster");
        expect(bNext.info.join(" ")).toContain("stop work");
    });
});

describe("aliases + catalogs (§8.7)", () => {
    test("done alias finishes; close → verb catalog; unknown taskId → task catalog; unknown id → list hint", () => {
        const env = freshEnv();
        const { handoff } = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        getHandoff({ id: handoff.id, claim: true }, env.depsFor(B));
        executeHandoffActions(
            { id: handoff.id, actions: [{ action: "check", taskId: "t1", proof: { answer: "ok" } }] },
            env.depsFor(B)
        );

        const done = executeHandoffActions({ id: handoff.id, actions: ["done"] }, env.depsFor(B));
        expect(done.results[0].action).toBe("finish_handoff");
        expect(done.results[0].ok).toBe(true);

        const close = executeHandoffActions({ id: handoff.id, actions: ["close"] }, env.depsFor(B));
        expect(close.results[0].ok).toBe(false);
        expect(close.results[0].error).toContain("Valid actions:");
        expect(close.results[0].error).toContain("reopen_handoff");

        const reopen = executeHandoffActions({ id: handoff.id, actions: ["reopen_handoff"] }, env.depsFor(A));
        expect(reopen.results[0].ok).toBe(true);

        const badTask = executeHandoffActions(
            { id: handoff.id, actions: [{ action: "check_task", taskId: "t9", proof: { answer: "x" } }] },
            env.depsFor(B)
        );
        expect(badTask.results[0].ok).toBe(false);
        expect(badTask.results[0].error).toContain("t1");

        expect(() => getHandoff({ id: "zzz" }, env.depsFor(B))).toThrow(/handoff_list/);
    });

    test("id tolerance: h_ prefix optional, whitespace trimmed", () => {
        const env = freshEnv();
        const { handoff } = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        const bare = handoff.id.replace(/^h_/, "");
        const res = getHandoff({ id: `  ${bare} ` }, env.depsFor(B));
        expect(res.handoff.id).toBe(handoff.id);
    });
});

describe("null sessions (§8.8) + editId", () => {
    test("null never matches null; editId is the only credential for id-less sessions", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(NULL1));

        const denied = executeHandoffActions(
            { id: posted.handoff.id, actions: [{ action: "modify_handoff", title: "hijacked" }] },
            env.depsFor(NULL2)
        );
        expect(denied.results[0].ok).toBe(false);
        expect(denied.results[0].error).toContain("editId");

        const allowed = executeHandoffActions(
            { id: posted.handoff.id, editId: posted.editId, actions: [{ action: "modify_handoff", title: "renamed" }] },
            env.depsFor(NULL2)
        );
        expect(allowed.results[0].ok).toBe(true);
        expect(allowed.handoff.title).toBe("renamed");
    });

    test("null session cannot claim; editId never leaks to non-posters", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));

        const claim = getHandoff({ id: posted.handoff.id, claim: true }, env.depsFor(NULL1));
        expect(claim.handoff.claimedBy).toHaveLength(0);
        expect(claim.info.join(" ")).toContain("cannot claim");
        expect(claim.editId).toBeUndefined();

        const posterRead = getHandoff({ id: posted.handoff.id }, env.depsFor(A));
        expect(posterRead.editId).toBe(posted.editId);
    });
});

describe("fold-after-append truthfulness (§8.9c)", () => {
    test("claim+check batch reflects a cancel that landed first", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        executeHandoffActions({ id: posted.handoff.id, actions: ["cancel_handoff"] }, env.depsFor(A));

        const b = executeHandoffActions(
            {
                id: posted.handoff.id,
                actions: ["claim", { action: "check_task", taskId: "t1", proof: { answer: "x" } }],
            },
            env.depsFor(B)
        );
        expect(b.results[0].ok).toBe(false);
        expect(b.results[1].ok).toBe(false);
        expect(b.handoff.status).toBe("cancelled");
    });

    test("claim earlier in the same actions array counts for later verbs", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        const b = executeHandoffActions(
            {
                id: posted.handoff.id,
                actions: ["claim", { action: "check_task", taskId: "t1", proof: { answer: "x" } }, "finish_handoff"],
            },
            env.depsFor(B)
        );
        expect(b.results.map((r) => r.ok)).toEqual([true, true, true]);
        expect(b.handoff.status).toBe("done");
    });

    test("unclaimed session using a claimer verb gets claim-first guidance", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        const b = executeHandoffActions(
            { id: posted.handoff.id, actions: [{ action: "check_task", taskId: "t1", proof: { answer: "x" } }] },
            env.depsFor(B)
        );
        expect(b.results[0].ok).toBe(false);
        expect(b.results[0].error).toContain("claim first");
    });
});

describe("a session without a claim", () => {
    test("comments with a screenshot, and still cannot tick, deny or finish", () => {
        const env = freshEnv();
        const { handoff } = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        getHandoff({ id: handoff.id, claim: true }, env.depsFor(B));
        const shot = join(env.base, "..", "evidence.png");
        writeFileSync(shot, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]));

        const comment = executeHandoffActions(
            { id: handoff.id, actions: [{ action: "comment", text: "seen 14 times more", screenshots: [shot] }] },
            env.depsFor(C)
        );
        expect(comment.results.map((result) => result.ok)).toEqual([true]);
        expect(comment.handoff.comments[0]).toMatchObject({
            text: "seen 14 times more",
            by: { sessionId: "session-c" },
        });
        expect(comment.handoff.comments[0].attachmentIds).toHaveLength(1);
        expect(comment.handoff.claimedBy.map((claimer) => claimer.sessionId)).toEqual(["session-b"]);

        const others = executeHandoffActions(
            {
                id: handoff.id,
                actions: [
                    { action: "check_task", taskId: "t1", proof: { answer: "x" } },
                    { action: "deny_task", taskId: "t1", reason: "no" },
                    { action: "attach_file", path: shot, taskId: "t1" },
                    "finish_handoff",
                ],
            },
            env.depsFor(C)
        );
        expect(others.results.map((result) => result.ok)).toEqual([false, false, false, false]);
    });
});
describe("handoff_list (§8.12)", () => {
    test("mine includes targeted-but-never-claimed", () => {
        const env = freshEnv();
        postHandoff({ title: "other", tasks: [{ text: "x" }] }, env.depsFor(A));
        const targeted = postHandoff(
            { title: "for-c", tasks: [{ text: "x" }], target: { sessionId: "session-c" } },
            env.depsFor(A)
        );

        const mineC = listHandoffs({ mine: true }, env.depsFor(C));
        expect(mineC.handoffs.map((h) => h.id)).toEqual([targeted.handoff.id]);
    });

    test("mine and auto-claim match a target abbreviated to the leading id segment", () => {
        const env = freshEnv();
        const FULL = byFor("cd4e9457-105b-45f5-829d-9c4f554df36a", "worker");
        const OTHER = byFor("cd4e9458-0000-0000-0000-000000000000", "other-worker");
        const targeted = postHandoff(
            { title: "for-prefix", tasks: [{ text: "x" }], target: { sessionId: "cd4e9457" } },
            env.depsFor(A)
        );

        expect(listHandoffs({ mine: true }, env.depsFor(FULL)).handoffs.map((h) => h.id)).toEqual([
            targeted.handoff.id,
        ]);
        // A session whose id merely starts with similar characters is not the target.
        expect(listHandoffs({ mine: true }, env.depsFor(OTHER)).handoffs).toHaveLength(0);

        const got = getHandoff({ id: targeted.handoff.id }, env.depsFor(FULL));
        expect(got.handoff.status).toBe("claimed");
        expect(got.handoff.claimedBy?.[0]?.sessionId).toBe("cd4e9457-105b-45f5-829d-9c4f554df36a");
    });

    test("a prefix shorter than one id segment never establishes identity", () => {
        const env = freshEnv();
        const FULL = byFor("cd4e9457-105b-45f5-829d-9c4f554df36a", "worker");
        postHandoff({ title: "too-short", tasks: [{ text: "x" }], target: { sessionId: "cd4e" } }, env.depsFor(A));

        expect(listHandoffs({ mine: true }, env.depsFor(FULL)).handoffs).toHaveLength(0);
    });

    test("an abbreviated ACTOR never inherits poster authority from the full session", () => {
        const env = freshEnv();
        const POSTER = byFor("cd4e9457-105b-45f5-829d-9c4f554df36a", "poster");
        // Paste blocks publish the leading segment, so treating it as identity
        // would hand poster verbs to anyone who read one.
        const ABBREV = byFor("cd4e9457", "impostor");
        const { handoff } = postHandoff({ title: "T", tasks: [{ text: "x" }] }, env.depsFor(POSTER));

        const res = executeHandoffActions(
            { id: handoff.id, actions: [{ action: "cancel_handoff" }] },
            env.depsFor(ABBREV)
        );

        expect(res.results[0].ok).toBe(false);
        expect(res.results[0].error).toContain("Poster credential required");
        expect(res.handoff.status).not.toBe("cancelled");
    });

    test("open filters and paging info", () => {
        const env = freshEnv();
        const done = postHandoff({ title: "done-one", tasks: [{ text: "x" }] }, env.depsFor(A));
        executeHandoffActions(
            {
                id: done.handoff.id,
                actions: ["claim", { action: "check_task", taskId: "t1", proof: { answer: "y" } }, "done"],
            },
            env.depsFor(B)
        );

        const open = listHandoffs({ open: true }, env.depsFor(A));
        expect(open.handoffs.every((h) => h.status === "open" || h.status === "claimed")).toBe(true);
        expect(open.handoffs.some((h) => h.id === done.handoff.id)).toBe(false);
    });
});

describe("reopen paths (§8.13)", () => {
    test("finisher reopens own finish; a different claimer cannot; poster reopens cancelled", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        getHandoff({ id: posted.handoff.id, claim: true }, env.depsFor(B));
        getHandoff({ id: posted.handoff.id, claim: true }, env.depsFor(C));
        executeHandoffActions(
            { id: posted.handoff.id, actions: [{ action: "finish_handoff", force: true }] },
            env.depsFor(B)
        );

        const cReopen = executeHandoffActions({ id: posted.handoff.id, actions: ["reopen_handoff"] }, env.depsFor(C));
        expect(cReopen.results[0].ok).toBe(false);
        expect(cReopen.results[0].error).toContain("whose own finish");

        const bReopen = executeHandoffActions({ id: posted.handoff.id, actions: ["reopen_handoff"] }, env.depsFor(B));
        expect(bReopen.results[0].ok).toBe(true);
        expect(bReopen.handoff.status).toBe("claimed");

        executeHandoffActions({ id: posted.handoff.id, actions: ["cancel_handoff"] }, env.depsFor(A));
        const posterReopen = executeHandoffActions(
            { id: posted.handoff.id, actions: ["reopen_handoff"] },
            env.depsFor(A)
        );
        expect(posterReopen.results[0].ok).toBe(true);
        expect(posterReopen.handoff.status).toBe("claimed");
    });
});

describe("attachments + comments (§8.16b/16c agent side)", () => {
    test("attach_file ingests; comment screenshots sugar; proof screenshots sugar; cap enforced", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        getHandoff({ id: posted.handoff.id, claim: true }, env.depsFor(B));

        const shot = join(env.base, "..", "shot.png");
        writeFileSync(shot, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]));

        const attach = executeHandoffActions(
            { id: posted.handoff.id, actions: [{ action: "attach_file", path: shot, taskId: "t1", note: "before" }] },
            env.depsFor(B)
        );
        expect(attach.results[0].ok).toBe(true);
        expect(attach.results[0].attachmentId).toBeDefined();
        expect(attach.handoff.attachments).toHaveLength(1);
        expect(attach.handoff.attachments[0].taskId).toBe("t1");
        expect(attach.handoff.attachments[0].missing).toBeUndefined();
        expect(attach.handoff.attachments[0].path).toBeDefined();

        const comment = executeHandoffActions(
            { id: posted.handoff.id, actions: [{ action: "comment", text: "see shot", screenshots: [shot] }] },
            env.depsFor(B)
        );
        expect(comment.results[0].ok).toBe(true);
        expect(comment.handoff.comments[0].attachmentIds).toHaveLength(1);
        expect(comment.handoff.attachments).toHaveLength(2);

        const check = executeHandoffActions(
            {
                id: posted.handoff.id,
                actions: [{ action: "check_task", taskId: "t1", proof: { answer: "done", screenshots: [shot] } }],
            },
            env.depsFor(B)
        );
        expect(check.results[0].ok).toBe(true);
        expect(check.handoff.tasks[0].proof?.attachmentIds).toHaveLength(1);

        const big = join(env.base, "..", "big.bin");
        writeFileSync(big, new Uint8Array(10 * 1024 * 1024 + 1));
        const over = executeHandoffActions(
            { id: posted.handoff.id, actions: [{ action: "attach_file", path: big }] },
            env.depsFor(B)
        );
        expect(over.results[0].ok).toBe(false);
        expect(over.results[0].error).toContain("10 MB");
    });
});

describe("dashboard owner authority (§7.1)", () => {
    test("human actor bypasses claim + poster credentials; stamped via dashboard", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));

        const human = executeHandoffActions(
            {
                id: posted.handoff.id,
                actions: [
                    { action: "check_task", taskId: "t1", proof: { answer: "Verified manually via dashboard" } },
                    { action: "add_tasks", tasks: [{ text: "follow-up" }] },
                    { action: "comment", text: "looks good" },
                ],
            },
            env.depsFor(DASHBOARD_ACTOR)
        );
        expect(human.results.map((r) => r.ok)).toEqual([true, true, true]);
        expect(human.handoff.tasks[0].checkedBy?.agent).toBe("human");
        expect(human.handoff.tasks[0].checkedBy?.via).toBe("dashboard");
        expect(human.handoff.comments[0].by.agent).toBe("human");

        // Human actor is NOT a session identity: it never becomes poster session.
        const humanRead = getHandoff({ id: posted.handoff.id }, env.depsFor(DASHBOARD_ACTOR));
        expect(humanRead.editId).toBe(posted.editId);
    });
});

describe("actions[] item shape errors", () => {
    test("malformed item gets the item-shape gloss; empty actions throws", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));

        const bad = executeHandoffActions(
            { id: posted.handoff.id, actions: [42 as unknown as string] },
            env.depsFor(A)
        );
        expect(bad.results[0].ok).toBe(false);
        expect(bad.results[0].error).toContain('{ action: "<verb>"');

        expect(() => executeHandoffActions({ id: posted.handoff.id, actions: [] }, env.depsFor(A))).toThrow(
            /actions array/
        );
    });
});

describe("fold redesign (G5/G8/G11)", () => {
    test("uncheck keeps proof and clears checkedBy/checkedTs", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        getHandoff({ id: posted.handoff.id, claim: true }, env.depsFor(B));
        executeHandoffActions(
            { id: posted.handoff.id, actions: [{ action: "check_task", taskId: "t1", proof: { answer: "done" } }] },
            env.depsFor(B)
        );

        const unchecked = executeHandoffActions(
            { id: posted.handoff.id, actions: [{ action: "uncheck_task", taskId: "t1" }] },
            env.depsFor(B)
        );
        expect(unchecked.results[0].ok).toBe(true);
        expect(unchecked.handoff.tasks[0].checked).toBe(false);
        expect(unchecked.handoff.tasks[0].proof?.answer).toBe("done");
        expect(unchecked.handoff.tasks[0].checkedBy).toBeUndefined();
        expect(unchecked.handoff.tasks[0].checkedTs).toBeUndefined();
    });

    test("claim copies repoRoot/commitSha/agent; dashboard claim/unclaim by human identity", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));

        const claimed = getHandoff({ id: posted.handoff.id, claim: true }, env.depsFor(B));
        const agentClaim = claimed.handoff.claimedBy.find((c) => c.sessionId === B.sessionId);
        expect(agentClaim?.repoRoot).toBe(B.repoRoot);
        expect(agentClaim?.commitSha).toBe(B.commitSha);
        expect(agentClaim?.agent).toBe(B.agent);

        const dashClaim = executeHandoffActions(
            { id: posted.handoff.id, actions: ["claim"] },
            env.depsFor(DASHBOARD_ACTOR)
        );
        expect(dashClaim.results[0].ok).toBe(true);
        expect(dashClaim.handoff.claimedBy.some((c) => c.agent === "human")).toBe(true);

        const dashUnclaim = executeHandoffActions(
            { id: posted.handoff.id, actions: ["unclaim"] },
            env.depsFor(DASHBOARD_ACTOR)
        );
        expect(dashUnclaim.results[0].ok).toBe(true);
        expect(dashUnclaim.handoff.claimedBy.some((c) => c.agent === "human")).toBe(false);
        // Agent claim untouched.
        expect(dashUnclaim.handoff.claimedBy.some((c) => c.sessionId === B.sessionId)).toBe(true);
    });

    test("two null-sessionId non-human claims never match each other", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "T", tasks: [{ text: "one" }] }, env.depsFor(A));
        const nullA = byFor(null, "cron-a");
        const nullB = byFor(null, "cron-b");

        const aTry = executeHandoffActions({ id: posted.handoff.id, actions: ["claim"] }, env.depsFor(nullA));
        expect(aTry.results[0].ok).toBe(false);
        expect(aTry.results[0].error).toContain("sessionId");

        const bTry = executeHandoffActions({ id: posted.handoff.id, actions: ["claim"] }, env.depsFor(nullB));
        expect(bTry.results[0].ok).toBe(false);
        expect(posted.handoff.claimedBy?.length ?? 0).toBe(0);
        expect(bTry.handoff.claimedBy).toHaveLength(0);
    });
});

describe("handoff project (a handoff names the project it is for)", () => {
    const tasks = [{ text: "one" }];

    test("launch links never use the poster checkout for a different bare project", () => {
        const env = freshEnv();
        const seen: Array<string | null> = [];
        const link = { url: "https://links.example.test/cmux/claude/run", markdown: "cmux-claude" };
        const deps = {
            ...env.depsFor(A),
            linkFor: () => link,
            mintLaunchLink: (input: { cwd: string | null }) => {
                seen.push(input.cwd);
                return link;
            },
        };
        const different = postHandoff({ title: "Other", tasks, project: "acme-tools" }, deps);
        const same = postHandoff({ title: "Same", tasks, project: "TestProj" }, deps);
        const normal = postHandoff({ title: "Default", tasks }, deps);
        const path = mkdtempSync(join(tmpdir(), "handoff-launch-"));
        const namedPath = postHandoff({ title: "Path", tasks, project: path }, deps);

        expect(different.paste.runLink).toBeUndefined();
        expect(same.paste.runLink).toEqual(link);
        expect(normal.paste.runLink).toEqual(link);
        expect(namedPath.paste.runLink).toEqual(link);
        expect(seen).toEqual(["/tmp/test", "/tmp/test", path]);
    });

    test("a project name wins over the poster's folder, which postedByContext keeps", () => {
        const env = freshEnv();
        const res = postHandoff({ title: "For acme-tools", tasks, project: "acme-tools" }, env.depsFor(A));

        expect(res.handoff.project).toBe("acme-tools");
        expect(res.handoff.postedByContext.project).toBe("TestProj");
        expect(res.handoff.postedByContext.cwd).toBe("/tmp/test");
        expect(listHandoffs({ project: "acme-tools" }, env.depsFor(A)).handoffs.map((h) => h.id)).toEqual([
            res.handoff.id,
        ]);
        expect(listHandoffs({ project: "TestProj" }, env.depsFor(A)).handoffs).toHaveLength(0);
    });

    test("a paged list says which rows the page holds, not only how many", () => {
        const env = freshEnv();
        postHandoff({ title: "First", tasks }, env.depsFor(A));
        postHandoff({ title: "Second", tasks }, env.depsFor(A));
        postHandoff({ title: "Third", tasks }, env.depsFor(A));

        const first = listHandoffs({ limit: 2 }, env.depsFor(A));
        expect(first.handoffs).toHaveLength(2);
        expect(first.info[0]).toBe("3 handoffs matched; showing 2.");
        expect(first.info.join(" ")).toContain("pass offset: 2");

        const second = listHandoffs({ limit: 2, offset: 2 }, env.depsFor(A));
        expect(second.handoffs).toHaveLength(1);
        expect(second.info[0]).toBe("3 handoffs matched; showing rows 3-3 (offset 2 skipped the first 2).");
        expect(second.info.join(" ")).not.toContain("More available");

        const past = listHandoffs({ limit: 2, offset: 5 }, env.depsFor(A));
        expect(past.handoffs).toHaveLength(0);
        expect(past.info[0]).toBe("3 handoffs matched; showing none (offset 5 is past the last row).");
    });

    test("a repository path resolves to its project: a folder outside git by its name, a subfolder by its repo", () => {
        const env = freshEnv();
        const plain = join(mkdtempSync(join(tmpdir(), "handoff-project-")), "acme-tools");
        mkdirSync(plain);
        const outside = postHandoff({ title: "Plain folder", tasks, project: plain }, env.depsFor(A));
        const fromRoot = postHandoff({ title: "Repo root", tasks, project: process.cwd() }, env.depsFor(A));
        const fromSub = postHandoff(
            { title: "Repo subfolder", tasks, project: join(process.cwd(), "src", "handoff") },
            env.depsFor(A)
        );

        expect(outside.handoff.project).toBe(basename(plain));
        expect(fromRoot.handoff.project).not.toBe("TestProj");
        expect(fromSub.handoff.project).toBe(fromRoot.handoff.project);
        expect(outside.handoff.postedByContext.cwd).toBe("/tmp/test");
    });

    test("without project the poster's folder names it; a path that is not a folder is refused", () => {
        const env = freshEnv();
        const res = postHandoff({ title: "Default", tasks }, env.depsFor(A));

        expect(res.handoff.project).toBe("TestProj");
        expect(() =>
            postHandoff({ title: "Typo", tasks, project: join(tmpdir(), "no-such-folder-x9") }, env.depsFor(A))
        ).toThrow(/is not a folder/);
        expect(() => postHandoff({ title: "Blank", tasks, project: "  " }, env.depsFor(A))).toThrow(
            /project name or a repository path/
        );
    });

    test("project history follows the folded state through a batch and rebuild", () => {
        const env = freshEnv();
        const posted = postHandoff({ title: "Moves", tasks }, env.depsFor(A));
        const moved = executeHandoffActions(
            {
                id: posted.handoff.id,
                actions: [
                    { action: "modify_handoff", project: "project-b" },
                    { action: "modify_handoff", project: "project-c" },
                ],
            },
            env.depsFor(A)
        );
        expect(moved.results.map((result) => result.ok)).toEqual([true, true]);
        expect(moved.handoff.project).toBe("project-c");
        // A concurrent writer may append an event prepared against an older snapshot.
        expect(
            formatHandoffEvent(
                {
                    ev: "modify_handoff",
                    ts: new Date().toISOString(),
                    uid: "watch-stale-move",
                    id: posted.handoff.id,
                    by: A,
                    project: "project-d",
                    fromProject: "TestProj",
                },
                new Map()
            )
        ).toContain("project → project-d");
        appendHandoffEvents(
            [
                {
                    ev: "modify_handoff",
                    ts: new Date().toISOString(),
                    uid: "stale-project-move",
                    id: posted.handoff.id,
                    by: A,
                    project: "project-d",
                    fromProject: "TestProj",
                },
            ],
            env.base
        );

        const assertHistory = () => {
            const trace = getHandoff({ id: posted.handoff.id, include: ["events"] }, env.depsFor(A));
            const moves = "events" in trace ? trace.events.filter((event) => event.ev === "modify_handoff") : [];
            expect(moves).toHaveLength(3);
            const previous = (project: string) =>
                moves.find((event) => "project" in event && event.project === project);
            expect(previous("project-b")).toMatchObject({ fromProject: "TestProj", outcome: { applied: true } });
            expect(previous("project-c")).toMatchObject({ fromProject: "project-b", outcome: { applied: true } });
            expect(previous("project-d")).toMatchObject({ fromProject: "project-c", outcome: { applied: true } });
        };
        assertHistory();
        const db = openHandoffModel(env.dbPath);
        try {
            rebuildHandoffModel(db, env.base);
        } finally {
            db.close();
        }
        assertHistory();
    });

    test("modify_handoff moves the project, records from → to in the events, and stays a poster verb", () => {
        const env = freshEnv();
        // A clock that ticks per event: two writes in the same millisecond have no defined "newest" (the uid is random).
        const base = Date.now();
        let tick = 0;
        const nowIso = () => new Date(base + ++tick).toISOString();
        const posted = postHandoff({ title: "Filed wrong", tasks }, { ...env.depsFor(A), nowIso });

        const stranger = executeHandoffActions(
            { id: posted.handoff.id, actions: [{ action: "modify_handoff", project: "acme-tools" }] },
            { ...env.depsFor(B), nowIso }
        );
        expect(stranger.results[0].ok).toBe(false);
        expect(stranger.handoff.project).toBe("TestProj");

        const moved = executeHandoffActions(
            { id: posted.handoff.id, actions: [{ action: "modify_handoff", project: "acme-tools" }] },
            { ...env.depsFor(A), nowIso }
        );
        expect(moved.results[0].ok).toBe(true);
        expect(moved.handoff.project).toBe("acme-tools");
        expect(moved.handoff.postedByContext.project).toBe("TestProj");
        expect(listHandoffs({ project: "acme-tools" }, env.depsFor(A)).handoffs.map((h) => h.id)).toEqual([
            posted.handoff.id,
        ]);

        const trace = getHandoff({ id: posted.handoff.id, include: ["events"] }, env.depsFor(A));
        // Newest first: the poster's applied move, then the stranger's refused one.
        const moves = "events" in trace ? trace.events.filter((e) => e.ev === "modify_handoff") : [];
        expect(
            moves.map((e) => [
                "fromProject" in e ? e.fromProject : undefined,
                "project" in e ? e.project : undefined,
                e.outcome?.applied,
            ])
        ).toEqual([
            ["TestProj", "acme-tools", true],
            ["TestProj", "acme-tools", false],
        ]);

        const typo = executeHandoffActions(
            {
                id: posted.handoff.id,
                actions: [{ action: "modify_handoff", project: join(tmpdir(), "no-such-folder-x9") }],
            },
            env.depsFor(A)
        );
        expect(typo.results[0].ok).toBe(false);
        expect(typo.results[0].error).toContain("is not a folder");
        expect(typo.handoff.project).toBe("acme-tools");
    });
});

// Characterization tests (2026-11-04): the poster a handoff records when no actor is injected, before the
// agent-context gatherers are unified. `buildBy` is private; it runs inside `postHandoff`.
describe("characterization: the poster stamp (buildBy)", () => {
    const ctx = {
        agent: "codex" as const,
        sessionId: "codex-thread-1",
        sessionTitle: "Fixture poster title",
        aiAgent: null,
        branch: "feat/fixture",
        cwd: "/fixture/repo/sub",
        repoRoot: "/fixture/repo",
        project: "FixtureRepo",
        commitSha: "abc1234",
        isWorktree: false,
    };

    function depsWith(extra: Record<string, unknown>) {
        const env = freshEnv();
        return { base: env.base, dbPath: env.dbPath, ...extra };
    }

    test("stamps the agent, session, title, checkout and cwd of the resolved context", () => {
        const { handoff } = postHandoff({ title: "T", tasks: [{ text: "one" }] }, depsWith({ ctx }));

        expect(handoff.postedByContext).toEqual({
            sessionId: "codex-thread-1",
            sessionTitle: "Fixture poster title",
            agent: "codex",
            aiAgent: null,
            branch: "feat/fixture",
            cwd: "/fixture/repo/sub",
            repoRoot: "/fixture/repo",
            project: "FixtureRepo",
            commitSha: "abc1234",
            isWorktree: false,
        });
    });

    test("an injected actor replaces the stamp whole, and the context is not consulted", () => {
        const { handoff } = postHandoff({ title: "T", tasks: [{ text: "one" }] }, depsWith({ by: A, ctx }));

        expect(handoff.postedByContext).toEqual(A);
    });

    test("with no context given, a caller scope names the agent, the session and the cwd", () => {
        const env = freshEnv();
        const { handoff } = runAsCaller({ agent: "grok", sessionId: "grok-session-1", cwd: env.base }, () =>
            postHandoff({ title: "T", tasks: [{ text: "one" }] }, { base: env.base, dbPath: env.dbPath })
        );

        expect(handoff.postedByContext).toMatchObject({
            agent: "grok",
            sessionId: "grok-session-1",
            cwd: env.base,
            aiAgent: null,
            isWorktree: false,
        });
    });

    test("a caller scope with no session stamps a null session", () => {
        const env = freshEnv();
        const { handoff } = runAsCaller({ agent: "codex", sessionId: null, cwd: env.base }, () =>
            postHandoff({ title: "T", tasks: [{ text: "one" }] }, { base: env.base, dbPath: env.dbPath })
        );

        expect(handoff.postedByContext).toMatchObject({ agent: "codex", sessionId: null, cwd: env.base });
    });
});
