import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runStep } from "@app/gitlab/commands/review-judgements";
import { SafeJSON } from "@genesiscz/utils/json";
import { parseJudgements } from "./judgements";
import type { KnownItem } from "./judgements-check";
import {
    alreadyPosted,
    blockingErrors,
    describeStep,
    landedNote,
    ledgerPath,
    loadLedger,
    pendingDraftFor,
    planPost,
    readBack,
    readBackPosted,
    saveLedger,
    stepHash,
    unverifiedSteps,
} from "./judgements-post";

const KNOWN: KnownItem[] = [
    {
        id: "T01",
        kind: "T",
        pair: { kind: "discussion", value: "aaaa1111" },
        path: "src/a.ts",
        line: 3,
        body: "Why?",
        author: "reviewer",
    },
    {
        id: "D01",
        kind: "D",
        pair: { kind: "draft", value: "900" },
        path: "src/a.ts",
        line: 2,
        body: "Old text",
        author: "me",
    },
    {
        id: "D02",
        kind: "D",
        pair: { kind: "draft", value: "901" },
        path: "src/a.ts",
        line: 5,
        body: "Remove me",
        author: "me",
    },
    {
        id: "D03",
        kind: "D",
        pair: { kind: "discussion", value: "bbbb2222" },
        publishedFrom: "902",
        path: "src/a.ts",
        line: 7,
        body: "Published question",
        author: "me",
    },
];

const block = (lines: string[]): string => lines.join("\n");

const FILE = block([
    "# MR !42 · give · head bbbbbbbbbb",
    "",
    "# T01 Why · discussion aaaa1111 · src/a.ts:3",
    "- Verdict: Valid [90%]",
    "- Action: reply-resolve",
    "- Proposed draft reply:",
    "",
    "```markdown",
    "Fixed.",
    "```",
    "",
    "# D01 Old text · draft 900 · src/a.ts:2",
    "- Verdict on the comment: Unclear [70%]",
    "- Action: reword",
    "- Proposed rewording:",
    "",
    "```markdown",
    "New text",
    "```",
    "",
    "# D02 Remove me · draft 901 · src/a.ts:5",
    "- Verdict on the comment: Wrong [90%]",
    "- Action: delete",
    "",
    "# D03 Published question · draft 902 · src/a.ts:7",
    "- Verdict on the comment: Answered by the code [80%]",
    "- Answer to the comment: Yes. [85%]",
    "- Action: delete",
    "- Proposed answer:",
    "",
    "```markdown",
    "Ano.",
    "```",
    "",
    "# N01 New finding",
    "- Anchor: src/a.ts:4 (old) `x`",
    "- Verdict: Bug [80%]",
    "- Action: comment",
    "- Proposed draft comment:",
    "",
    "```markdown",
    "Here.",
    "```",
    "",
    "# N02 Nothing to say",
    "- Verdict: Fine [60%]",
    "- Action: none",
]);

const plan = (ids: string[], answers: string[] = []) =>
    planPost({ judgements: parseJudgements(FILE), known: KNOWN, ids, answers, agent: "Opus" });

describe("comments post plan", () => {
    test("each item's Action becomes one step; none and keep are skipped", () => {
        const result = plan(["t01", "D01", "D02", "N01", "N02"]);

        expect(result.errors).toEqual([]);
        expect(result.skipped).toEqual([{ id: "N02", reason: "Action none" }]);
        expect(result.steps.map((step) => [step.id, step.kind])).toEqual([
            ["T01", "reply"],
            ["D01", "reword"],
            ["D02", "delete"],
            ["N01", "comment"],
        ]);
        expect(result.steps[0]).toMatchObject({ discussionId: "aaaa1111", body: "Fixed.", resolve: true });
        expect(result.steps[3]).toMatchObject({ anchor: { path: "src/a.ts", line: 4, side: "old" } });
        expect(describeStep(result.steps[0])).toBe('T01  reply+resolve thread aaaa1111 at src/a.ts:3  "Fixed."');
    });

    test("a plain comment takes a reply but never a resolve", () => {
        const plainKnown = KNOWN.map((item) => (item.id === "T01" ? { ...item, resolvable: false } : item));
        const run = (judgements: string) =>
            planPost({
                judgements: parseJudgements(judgements),
                known: plainKnown,
                ids: ["T01"],
                answers: [],
                agent: "Opus",
            });

        expect(run(FILE).errors).toEqual([
            { id: "T01", message: "a plain comment has nothing to resolve; use Action reply" },
        ]);
        expect(run(FILE.replace("- Action: reply-resolve", "- Action: reply")).steps[0]).toMatchObject({
            kind: "reply",
            resolve: false,
        });
    });

    test("a published draft cannot be deleted any more, but its answer goes into the thread it became, signed", () => {
        expect(plan(["D03"]).errors).toEqual([
            { id: "D03", message: "the draft was published; answer in its thread with --answers D03" },
        ]);
        expect(plan([], ["D03"]).steps).toEqual([
            {
                id: "D03",
                kind: "reply",
                discussionId: "bbbb2222",
                body: "[85%] Opus: Ano.",
                resolve: false,
                where: "thread bbbb2222 at src/a.ts:7",
            },
        ]);
    });

    test("an unpublished draft has nobody to answer, and an unknown id is an error, not a skip", () => {
        const withAnswer = FILE.replace(
            "- Action: reword",
            "- Action: reword\n- Proposed answer:\n\n```markdown\nAno.\n```"
        );

        expect(
            planPost({
                judgements: parseJudgements(withAnswer),
                known: KNOWN,
                ids: [],
                answers: ["D01"],
                agent: "Opus",
            }).errors[0]?.message
        ).toBe("nobody can reply to an unpublished draft; publish the review first (`comments publish`)");
        expect(plan(["X01"]).errors).toEqual([{ id: "X01", message: "no block in the judgements file" }]);
    });

    test("the ledger skips a step that landed with the same text, and only that", () => {
        const path = ledgerPath(
            { host: "https://gitlab.example.com", project: "group/app", iid: 42 },
            mkdtempSync(join(tmpdir(), "gt-ledger-"))
        );
        const [reply] = plan(["T01"]).steps;

        if (reply.kind !== "reply") {
            throw new Error("expected a reply step");
        }

        saveLedger(path, { T01: { kind: "reply", bodyHash: stepHash(reply), at: "2026-10-07T05:00:00Z" } });
        const ledger = loadLedger(path);

        expect(alreadyPosted(ledger, reply)).not.toBeNull();
        expect(alreadyPosted(ledger, { ...reply, body: "Fixed, differently." })).toBeNull();
    });

    test("a ledger that does not parse throws instead of reading as nothing posted, and keeps its bytes", () => {
        const path = ledgerPath(
            { host: "https://gitlab.example.com", project: "group/app", iid: 43 },
            mkdtempSync(join(tmpdir(), "gt-ledger-"))
        );
        const [reply] = plan(["T01"]).steps;
        mkdirSync(dirname(path), { recursive: true });
        const truncated = '{"T01": {"kind": "reply", "bodyHash": "0123456789abcdef", "at": "2026-10-07T05:0';
        writeFileSync(path, truncated);

        expect(() => loadLedger(path)).toThrow(`the review ledger ${path} cannot be read or does not parse`);
        expect(readFileSync(path, "utf8")).toBe(truncated);

        writeFileSync(path, '"T01"');
        expect(() => loadLedger(path)).toThrow("is not a JSON object");

        // Negative control: a valid ledger still loads and still skips the step it records.
        saveLedger(path, { T01: { kind: "reply", bodyHash: stepHash(reply), at: "2026-10-07T05:00:00Z" } });
        expect(alreadyPosted(loadLedger(path), reply)).not.toBeNull();
    });

    test("malformed ledger entries stop the load-to-post flow before any request", async () => {
        const path = join(mkdtempSync(join(tmpdir(), "gt-ledger-")), "ledger.json");
        const [reply] = plan(["T01"]).steps;
        const good = { kind: "reply", bodyHash: stepHash(reply), at: "2026-10-07T05:00:00Z" };
        const requests: string[] = [];
        const server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch(request) {
                requests.push(request.method);
                return Response.json({ id: 77, note: "Fixed." });
            },
        });

        try {
            for (const entry of [
                { kind: "reply", at: good.at },
                null,
                [],
                { ...good, kind: "unknown" },
                { ...good, bodyHash: "" },
                { ...good, sourceHash: "moved" },
                { ...good, at: 1 },
                { ...good, at: "invalid" },
                { ...good, draftId: "77" },
                { ...good, verified: "false" },
            ]) {
                const bytes = SafeJSON.stringify({ T01: entry });
                writeFileSync(path, bytes);
                const post = async () => {
                    const ledger = loadLedger(path);

                    if (!alreadyPosted(ledger, reply)) {
                        await runStep(
                            { host: `http://localhost:${server.port}`, token: "t", project: "group/app" },
                            "42",
                            reply,
                            { drafts: [], files: [] }
                        );
                    }
                };

                await expect(post()).rejects.toThrow("valid ledger entries");
                expect(requests).toEqual([]);
                expect(readFileSync(path, "utf8")).toBe(bytes);
            }

            writeFileSync(path, SafeJSON.stringify({ T01: { ...good, draftId: 77, verified: false } }));
            expect(unverifiedSteps(loadLedger(path), [reply])).toEqual([reply]);
        } finally {
            server.stop(true);
        }
    });

    test("the ledger key is the whole effect: a reply that now resolves, or a comment on a new line, is new", () => {
        const [reply, , , comment] = plan(["T01", "D01", "D02", "N01"]).steps;

        if (reply.kind !== "reply" || comment.kind !== "comment") {
            throw new Error("expected a reply and a comment step");
        }

        expect(stepHash({ ...reply, resolve: !reply.resolve })).not.toBe(stepHash(reply));
        expect(stepHash({ ...comment, anchor: { ...comment.anchor, line: 5 } })).not.toBe(stepHash(comment));
        expect(stepHash({ ...comment, where: "elsewhere" })).toBe(stepHash(comment));
    });

    test("a step that landed but was not read back is read back again, not posted again", () => {
        const [reply, reword] = plan(["T01", "D01"]).steps;
        const ledger = {
            T01: { kind: reply.kind, bodyHash: stepHash(reply), at: "2026-10-07T05:00:00Z", verified: false },
            D01: { kind: reword.kind, bodyHash: stepHash(reword), at: "2026-10-07T05:00:00Z", verified: true },
        };

        expect(alreadyPosted(ledger, reply)).not.toBeNull();
        expect(unverifiedSteps(ledger, [reply, reword]).map((step) => step.id)).toEqual(["T01"]);
    });

    test("a reply whose fix link moved to a newer commit is skipped, read back if it was not, and a changed text is posted", () => {
        const [reply] = plan(["T01"]).steps;

        if (reply.kind !== "reply") {
            throw new Error("expected a reply step");
        }

        const link = (sha: string) =>
            `<sup>[[fixed](https://gitlab.example.com/group/app/-/merge_requests/42/diffs?commit_id=${sha})]</sup>`;
        const written = { ...reply, body: "Fixed {{fixed src/b.ts}}." };
        const first = { ...reply, body: `Fixed ${link("aaaa")}.` };
        const later = { ...reply, body: `Fixed ${link("bbbb")}.` };
        const ledger = {
            T01: {
                kind: reply.kind,
                bodyHash: stepHash(first),
                sourceHash: stepHash(written),
                at: "2026-10-07T05:00:00Z",
                verified: false,
            },
        };
        const landed = alreadyPosted(ledger, later, written);

        expect(landed).not.toBeNull();
        expect(landedNote(landed, later)).toContain("fix link of an older commit, not read back yet");
        expect(landedNote({ ...ledger.T01, verified: true }, later)).toContain("skipped: the draft keeps that link");
        expect(landedNote(alreadyPosted(ledger, first, written), first)).toContain("not read back yet");
        expect(landedNote(null, later)).toBe("");
        expect(unverifiedSteps(ledger, [later])).toEqual([]);
        expect(unverifiedSteps(ledger, [later], new Map([["T01", written]]))).toEqual([later]);
        expect(alreadyPosted(ledger, later)).toBeNull();
        expect(alreadyPosted(ledger, later, { ...written, body: "Fixed for good {{fixed src/b.ts}}." })).toBeNull();
    });

    test("a verdict left as the skeleton's choices or a hint is not judged, for post as for check", () => {
        const unfilled = FILE.replace("- Verdict: Valid [90%]", "- Verdict: Valid | Invalid | Unclear");
        const hint = FILE.replace("- Verdict: Valid [90%]", "- Verdict: <Valid [NN%]>");

        for (const text of [unfilled, hint]) {
            const result = planPost({
                judgements: parseJudgements(text),
                known: KNOWN,
                ids: ["T01"],
                answers: [],
                agent: "Opus",
            });

            expect(result.steps).toEqual([]);
            expect(result.errors).toEqual([{ id: "T01", message: "not judged (no verdict)" }]);
        }
    });

    test("a pending draft with the same text at the same anchor is reused, not posted again", () => {
        const anchor = { path: "src/a.ts", line: 4, side: "old" as const, text: null, top: false };
        const drafts = [
            { id: 5, discussionId: null, path: "src/a.ts", line: 4, side: "old" as const, note: "Here." },
            { id: 6, discussionId: "aaaa1111", path: "src/a.ts", line: 4, side: "old" as const, note: "Here." },
        ];

        expect(pendingDraftFor({ drafts, anchor, body: "Here." })?.id).toBe(5);
        expect(pendingDraftFor({ drafts, anchor, body: "Elsewhere." })).toBeUndefined();
        expect(pendingDraftFor({ drafts, anchor: { ...anchor, line: 5 }, body: "Here." })).toBeUndefined();
        expect(pendingDraftFor({ drafts, anchor, body: "Here.", except: 5 })).toBeUndefined();
    });

    test("reuse needs the exact text and the anchor's side; a context line matches either side by its own number", () => {
        const code = "Use:\n\n```ts\nif (a) {\n    run();\n}\n```";
        const anchor = { path: "src/a.ts", line: 4, side: "new" as const, text: null, top: false };
        const at = (side: "new" | "old" | "both", note: string, oldLine: number | null = null) => ({
            id: 7,
            discussionId: null,
            path: "src/a.ts",
            line: 4,
            side,
            oldLine,
            note,
        });

        expect(
            pendingDraftFor({ drafts: [at("new", code.replace("    run", "run"))], anchor, body: code })
        ).toBeUndefined();
        expect(pendingDraftFor({ drafts: [at("new", code.replaceAll("\n", "\r\n"))], anchor, body: code })?.id).toBe(7);
        expect(pendingDraftFor({ drafts: [at("old", code)], anchor, body: code })).toBeUndefined();
        expect(pendingDraftFor({ drafts: [at("both", code, 3)], anchor, body: code })?.id).toBe(7);
        expect(
            pendingDraftFor({ drafts: [at("both", code, 3)], anchor: { ...anchor, side: "old", line: 3 }, body: code })
                ?.id
        ).toBe(7);
        expect(
            pendingDraftFor({ drafts: [at("both", code, 3)], anchor: { ...anchor, side: "old" }, body: code })
        ).toBeUndefined();
    });

    test("an error of no item blocks every post, an item's error only that item", () => {
        const errors = [
            { id: "file", message: "a fence swallowed N01" },
            { id: "item 7", message: "an item must be an object" },
            { id: "T01", message: "no badge" },
            { id: "D01", message: "empty text" },
        ];
        const itemIds = new Set(["T01", "D01"]);

        expect(blockingErrors({ errors, selected: new Set(["T01"]), itemIds }).map((e) => e.id)).toEqual([
            "file",
            "item 7",
            "T01",
        ]);
        expect(blockingErrors({ errors: errors.slice(3), selected: new Set(["T01"]), itemIds })).toEqual([]);
    });

    test("a move whose old draft cannot be deleted removes the new one again, so a re-run does not duplicate it", async () => {
        const calls: string[] = [];
        const server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch(request) {
                const path = new URL(request.url).pathname;
                calls.push(`${request.method} ${path.slice(path.indexOf("/draft_notes"))}`);

                if (request.method === "POST") {
                    return Response.json({ id: 77, note: "Moved." });
                }

                return path.endsWith("/900")
                    ? new Response("forbidden", { status: 403 })
                    : new Response(null, { status: 204 });
            },
        });

        try {
            const result = await runStep(
                { host: `http://localhost:${server.port}`, token: "t", project: "group/app" },
                "42",
                {
                    id: "D01",
                    kind: "move",
                    draftId: 900,
                    anchor: { path: "", line: 0, side: "new", text: null, top: true },
                    body: "Moved.",
                    where: "top-level",
                },
                { drafts: [], files: [] }
            );

            expect(result.ok).toBe(false);
            expect(result.error).toContain("the new draft 77 was removed again, so nothing changed");
            expect(calls).toEqual(["POST /draft_notes", "DELETE /draft_notes/900", "DELETE /draft_notes/77"]);
        } finally {
            server.stop(true);
        }
    });

    test("a move that reused a pending draft never deletes that draft when the old one cannot go", async () => {
        const calls: string[] = [];
        const server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch(request) {
                const path = new URL(request.url).pathname;
                calls.push(`${request.method} ${path.slice(path.indexOf("/draft_notes"))}`);

                return new Response("forbidden", { status: 403 });
            },
        });

        try {
            const result = await runStep(
                { host: `http://localhost:${server.port}`, token: "t", project: "group/app" },
                "42",
                {
                    id: "D01",
                    kind: "move",
                    draftId: 900,
                    anchor: { path: "", line: 0, side: "new", text: null, top: true },
                    body: "Moved.",
                    where: "top-level",
                },
                {
                    drafts: [{ id: 55, discussionId: null, path: null, line: null, side: null, note: "Moved." }],
                    files: [],
                }
            );

            expect(result.ok).toBe(false);
            expect(result.error).toContain("already pending as draft 55, which stays");
            expect(calls).toEqual(["DELETE /draft_notes/900"]);
        } finally {
            server.stop(true);
        }
    });

    test("a landed step whose fix link moved is read back against the text it posted, not the new link", () => {
        const [reply] = plan(["T01"]).steps;

        if (reply.kind !== "reply") {
            throw new Error("expected a reply step");
        }

        const first = {
            ...reply,
            body: "Fixed <sup>[[fixed](https://gitlab.example.com/acme/widgets/-/merge_requests/42/diffs?commit_id=aaaa)]</sup>.",
        };
        const later = { ...first, body: first.body.replace("aaaa", "bbbb") };
        const entry = { kind: reply.kind, bodyHash: stepHash(first), at: "2026-10-07T05:00:00Z", verified: false };
        const draftsWith = (note: string) => [
            { id: 1, discussionId: reply.discussionId, path: null, line: null, side: null, note },
        ];
        const ids = new Map<string, number>();
        const check = (step: typeof first, note: string | null) =>
            readBackPosted({ step, entry, drafts: note === null ? [] : draftsWith(note), draftIds: ids });

        expect(check(later, first.body)).toBeNull();
        expect(check(later, `${first.body}\r\n`)).toBeNull();
        expect(check(first, first.body)).toBeNull();
        expect(check(later, later.body)).toBe(
            "the pending draft does not hold the text posted 2026-10-07T05:00:00Z with the fix link of an older commit"
        );
        expect(check(later, null)).toContain("does not hold the text posted");
        expect(readBackPosted({ step: later, entry: undefined, drafts: draftsWith(first.body), draftIds: ids })).toBe(
            readBack(later, draftsWith(first.body), ids)
        );
    });

    test("read back checks the effect GitLab shows, not the call's answer", () => {
        const [reply, reword, remove, comment] = plan(["T01", "D01", "D02", "N01"]).steps;
        const drafts = [
            { id: 1, discussionId: "aaaa1111", path: null, line: null, side: null, note: "Fixed." },
            { id: 900, discussionId: null, path: "src/a.ts", line: 2, side: "new" as const, note: "New text" },
            { id: 5, discussionId: null, path: "src/a.ts", line: 9, side: "old" as const, note: "Here." },
        ];
        const ids = new Map([
            ["D01", 900],
            ["N01", 5],
        ]);

        expect(readBack(reply, drafts, ids)).toBeNull();
        expect(readBack(reword, drafts, ids)).toBeNull();
        expect(readBack(remove, drafts, ids)).toBeNull();
        expect(readBack(remove, [...drafts, { ...drafts[1], id: 901 }], ids)).toBe("draft 901 is still pending");
        expect(readBack(comment, drafts, ids)).toBe("the draft sits at src/a.ts:9, not src/a.ts:4 (old)");
    });
});
