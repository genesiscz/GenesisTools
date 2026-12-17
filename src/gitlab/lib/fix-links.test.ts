import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    expandFixLinks,
    expandJudgementsFixLinks,
    type FixLinkContext,
    findFixTokens,
    fixLink,
    type MrCommitSource,
    resolveFixCommit,
    wrongFixLinkForms,
} from "./fix-links";
import { parseJudgements, parseJudgementsFile } from "./judgements";
import { checkJudgements, checkLines, type KnownItem } from "./judgements-check";
import { planPost } from "./judgements-post";

const sha = (prefix: string): string => prefix.padEnd(40, "0");

const NEWEST = sha("a1a1a1a");
const MIDDLE = sha("f01b5af");
const OLDER = sha("f01b9e2");
const OLDEST = sha("0d0d0d0");

const CHANGED: Record<string, string[]> = {
    [NEWEST]: ["src/a.ts", "src/a.test.ts"],
    [MIDDLE]: ["src/a.ts", "src/b.ts"],
    [OLDER]: ["src/c.ts"],
    [OLDEST]: ["src/a.ts"],
};

function stubSource(): MrCommitSource & { asked: string[] } {
    const asked: string[] = [];

    return {
        asked,
        commitsNewestFirst: [NEWEST, MIDDLE, OLDER, OLDEST],
        changedPaths: async (commit) => {
            asked.push(commit);

            return new Set(CHANGED[commit] ?? []);
        },
    };
}

function context(source: MrCommitSource = stubSource()): FixLinkContext {
    return { host: "https://gitlab.example.com", project: "acme/widgets", iid: 42, source };
}

const urlOf = (commit: string, path: string): string =>
    `https://gitlab.example.com/acme/widgets/-/merge_requests/42/diffs?commit_id=${commit}&file_path=${encodeURIComponent(path)}#${createHash("sha1").update(path).digest("hex")}`;

describe("fixLink", () => {
    test("builds the sup-wrapped link with the diff of one file at one commit", () => {
        const link = fixLink({
            host: "gitlab.example.com",
            project: "acme/widgets",
            iid: 42,
            sha: "b8fe2ef63f7de8bb7a0ee01d32a4b4be5d2c8a11",
            path: "src/navigation/useDeepLinks.ts",
            label: "fixed",
        });

        expect(link).toBe(
            "<sup>[[fixed](https://gitlab.example.com/acme/widgets/-/merge_requests/42/diffs?commit_id=b8fe2ef63f7de8bb7a0ee01d32a4b4be5d2c8a11&file_path=src%2Fnavigation%2FuseDeepLinks.ts#a56a926e6b1a5416b1b75be7d39d439275e87021)]</sup>"
        );
    });

    test("the test label, a host with a scheme and a path that needs encoding", () => {
        const link = fixLink({
            host: "https://gitlab.example.com/",
            project: "acme/widgets",
            iid: 3,
            sha: MIDDLE,
            path: "src/[id]/a b.test.ts",
            label: "test",
        });

        expect(link).toStartWith("<sup>[[test](https://gitlab.example.com/acme/widgets/-/merge_requests/3/diffs?");
        expect(link).toContain("&file_path=src%2F%5Bid%5D%2Fa%20b.test.ts#");
        expect(link).toEndWith(")]</sup>");
    });

    test("a parenthesis in the path is encoded, so it cannot close the Markdown destination early", () => {
        const path = "src/a).ts";
        const link = fixLink({ host: "gitlab.example.com", project: "a/b", iid: 1, sha: MIDDLE, path, label: "fixed" });
        const destination = /^<sup>\[\[fixed\]\(([^()]*)\)\]<\/sup>$/.exec(link)?.[1];

        expect(destination).toContain("&file_path=src%2Fa%29.ts#");
        expect(destination).toEndWith(`#${createHash("sha1").update(path).digest("hex")}`);
        expect(
            fixLink({ host: "gitlab.example.com", project: "a/b", iid: 1, sha: MIDDLE, path: "(x).ts", label: "test" })
        ).toContain("&file_path=%28x%29.ts#");
    });

    test("refuses a short sha", () => {
        expect(() =>
            fixLink({
                host: "gitlab.example.com",
                project: "a/b",
                iid: 1,
                sha: "f01b5af",
                path: "a.ts",
                label: "fixed",
            })
        ).toThrow("full 40-character sha");
    });
});

describe("findFixTokens", () => {
    test("reads the label, the path and an optional sha", () => {
        const found = findFixTokens(
            "Done {{fixed src/a.ts}} and {{test src/a.test.ts@f01b5af}}, also {{ fixed  @scope/x.ts@ABCDEF1 }}."
        );

        expect(found.map((match) => match.token)).toEqual([
            { label: "fixed", path: "src/a.ts", sha: null },
            { label: "test", path: "src/a.test.ts", sha: "f01b5af" },
            { label: "fixed", path: "@scope/x.ts", sha: "ABCDEF1" },
        ]);
    });

    test("a token without a path is found as malformed, other braces are left alone", () => {
        const found = findFixTokens("{{fixed}} {{test-id}} {{ name }} {{fixed a.ts@zz}}");

        expect(found.map((match) => match.text)).toEqual(["{{fixed}}", "{{fixed a.ts@zz}}"]);
        expect(found[0].token).toBeNull();
        expect(found[1].token).toEqual({ label: "fixed", path: "a.ts@zz", sha: null });
    });

    test("a path with spaces runs to the optional sha and the closing braces", () => {
        const found = findFixTokens("Done {{fixed src/a b.test.ts}} and {{test src/my dir/a.ts@f01b5af }}.");

        expect(found.map((match) => match.token)).toEqual([
            { label: "fixed", path: "src/a b.test.ts", sha: null },
            { label: "test", path: "src/my dir/a.ts", sha: "f01b5af" },
        ]);
        expect(findFixTokens("{{fixed   }}")[0].token).toBeNull();
    });
});

describe("resolveFixCommit", () => {
    test("the newest commit of the MR that changes the path wins", async () => {
        const source = stubSource();

        expect(await resolveFixCommit({ source, iid: 42, path: "src/a.ts", sha: null })).toEqual({ sha: NEWEST });
        expect(await resolveFixCommit({ source, iid: 42, path: "src/b.ts", sha: null })).toEqual({ sha: MIDDLE });
        expect(await resolveFixCommit({ source, iid: 42, path: "src/c.ts", sha: null })).toEqual({ sha: OLDER });
    });

    test("a sha prefix picks that commit and reads only its changes", async () => {
        const source = stubSource();

        expect(await resolveFixCommit({ source, iid: 42, path: "src/a.ts", sha: "f01b5af" })).toEqual({ sha: MIDDLE });
        expect(await resolveFixCommit({ source, iid: 42, path: "src/a.ts", sha: MIDDLE.toUpperCase() })).toEqual({
            sha: MIDDLE,
        });
        expect(source.asked).toEqual([MIDDLE, MIDDLE]);
    });

    test("a path that no commit of the MR changes is an error", async () => {
        expect(await resolveFixCommit({ source: stubSource(), iid: 42, path: "src/none.ts", sha: null })).toEqual({
            error: "src/none.ts is changed in no commit of !42; write the path from the repository root",
        });
    });

    test("a sha that is not a commit of the MR is an error", async () => {
        expect(await resolveFixCommit({ source: stubSource(), iid: 42, path: "src/a.ts", sha: "deadbee" })).toEqual({
            error: "deadbee is not a commit of !42 (merge commits are not counted)",
        });
    });

    test("a sha prefix that matches two commits is an error naming both", async () => {
        expect(await resolveFixCommit({ source: stubSource(), iid: 42, path: "src/a.ts", sha: "f01b" })).toEqual({
            error: "f01b matches 2 commits of !42 (f01b5af000, f01b9e2000); write more of the sha",
        });
    });

    test("a path the given commit does not change is an error", async () => {
        expect(await resolveFixCommit({ source: stubSource(), iid: 42, path: "src/c.ts", sha: "f01b5af" })).toEqual({
            error: "src/c.ts is not changed in commit f01b5af000 of !42",
        });
    });

    test("a long MR is read six commits at a time and stops after the chunk with the hit", async () => {
        const commits = Array.from({ length: 20 }, (_, index) => sha(`c${String(index).padStart(2, "0")}`));
        const asked: string[] = [];
        const source: MrCommitSource = {
            commitsNewestFirst: commits,
            changedPaths: async (commit) => {
                asked.push(commit);

                return new Set(commit === commits[3] ? ["src/x.ts"] : []);
            },
        };

        expect(await resolveFixCommit({ source, iid: 1, path: "src/x.ts", sha: null })).toEqual({ sha: commits[3] });
        expect(asked).toEqual(commits.slice(0, 6));
    });
});

describe("expandFixLinks", () => {
    test("replaces each token with its link and leaves the rest of the text as written", async () => {
        const result = await expandFixLinks(
            "Fixed {{fixed src/a.ts}}, covered {{test src/a.test.ts}}. Older state {{fixed src/a.ts@f01b5af}}.",
            context()
        );

        expect(result.errors).toEqual([]);
        expect(result.text).toBe(
            [
                `Fixed ${fixLink({ host: "https://gitlab.example.com", project: "acme/widgets", iid: 42, sha: NEWEST, path: "src/a.ts", label: "fixed" })}`,
                `, covered ${fixLink({ host: "https://gitlab.example.com", project: "acme/widgets", iid: 42, sha: NEWEST, path: "src/a.test.ts", label: "test" })}`,
                `. Older state ${fixLink({ host: "https://gitlab.example.com", project: "acme/widgets", iid: 42, sha: MIDDLE, path: "src/a.ts", label: "fixed" })}.`,
            ].join("")
        );
        expect(result.text).toContain(urlOf(NEWEST, "src/a.ts"));
    });

    test("an unresolved token stays in the text and is reported with its own text", async () => {
        const result = await expandFixLinks("A {{fixed src/none.ts}} B {{fixed}} C", context());

        expect(result.text).toBe("A {{fixed src/none.ts}} B {{fixed}} C");
        expect(result.errors.map((error) => error.index)).toEqual([2, 26]);
        expect(result.errors.map((error) => error.message)).toEqual([
            "{{fixed src/none.ts}}: src/none.ts is changed in no commit of !42; write the path from the repository root",
            "{{fixed}}: not a fix link; write {{fixed <repo path>}}, {{test <repo path>}} or {{fixed <repo path>@<sha>}}",
        ]);
    });

    test("a text without a token is returned as it is, with no commit read", async () => {
        const source = stubSource();

        expect(await expandFixLinks("Nothing to cite here.", context(source))).toEqual({
            text: "Nothing to cite here.",
            errors: [],
        });
        expect(source.asked).toEqual([]);
    });
});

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
];

const RULES = { bannedWords: [], forbidDashes: true, ownThreadForbidden: [] };

const fileWith = (reply: string): string =>
    [
        "# MR !42 · receive · head bbbbbbbbbb",
        "",
        "# T01 Why · discussion aaaa1111 · src/a.ts:3",
        "- Verdict: Valid [90%]",
        "- Action: reply",
        "- Proposed draft reply:",
        "",
        "```markdown",
        reply,
        "```",
    ].join("\n");

const checkOf = (reply: string) =>
    checkJudgements({ judgements: parseJudgements(fileWith(reply)), known: KNOWN, files: null, rules: RULES });

describe("expandJudgementsFixLinks", () => {
    test("reads no commit when no judged text has a token, and returns the same judgements", async () => {
        const judgements = parseJudgements(fileWith("Fixed in the next push."));
        let loads = 0;
        const result = await expandJudgementsFixLinks(judgements, async () => {
            loads++;

            return context();
        });

        expect(loads).toBe(0);
        expect(result.judgements).toBe(judgements);
        expect(result.problems).toEqual([]);
    });

    test("a token in an item without a verdict is left alone and reads no commit", async () => {
        const text = fileWith("Fixed {{fixed src/a.ts}}.").replace("- Verdict: Valid [90%]\n", "");
        let loads = 0;
        const result = await expandJudgementsFixLinks(parseJudgements(text), async () => {
            loads++;

            return context();
        });

        expect(loads).toBe(0);
        expect(result.problems).toEqual([]);
    });

    test("expands a copy: the parsed file keeps its tokens, the copy holds the links", async () => {
        const judgements = parseJudgements(fileWith("Fixed {{fixed src/a.ts}}, test {{test src/a.test.ts}}."));
        const result = await expandJudgementsFixLinks(judgements, async () => context());
        const reply = result.judgements.items[0].fences.get("Proposed draft reply") ?? "";

        expect(result.problems).toEqual([]);
        expect(judgements.items[0].fences.get("Proposed draft reply")).toBe(
            "Fixed {{fixed src/a.ts}}, test {{test src/a.test.ts}}."
        );
        expect(reply).toContain(`<sup>[[fixed](${urlOf(NEWEST, "src/a.ts")})]</sup>`);
        expect(reply).toContain(`<sup>[[test](${urlOf(NEWEST, "src/a.test.ts")})]</sup>`);
    });

    test("a JSON judgements file expands the same way", async () => {
        const json = SafeJSON.stringify({
            mr: 42,
            items: [
                {
                    id: "T01",
                    pair: "discussion aaaa1111",
                    fields: { Verdict: "Valid [90%]", Action: "reply" },
                    texts: { "Proposed draft reply": "Fixed {{fixed src/b.ts}}." },
                },
            ],
        });
        const result = await expandJudgementsFixLinks(parseJudgementsFile(json, "MR42.json"), async () => context());

        expect(result.problems).toEqual([]);
        expect(result.judgements.items[0].fences.get("Proposed draft reply")).toBe(
            `Fixed <sup>[[fixed](${urlOf(MIDDLE, "src/b.ts")})]</sup>.`
        );
    });

    test("comments post sends the resolved text", async () => {
        const judgements = parseJudgements(fileWith("Fixed {{fixed src/b.ts}}."));
        const { judgements: resolved } = await expandJudgementsFixLinks(judgements, async () => context());
        const plan = planPost({ judgements: resolved, known: KNOWN, ids: ["T01"], answers: [], agent: "Opus" });

        expect(plan.errors).toEqual([]);
        expect(plan.steps).toHaveLength(1);
        expect(plan.steps[0]).toMatchObject({
            kind: "reply",
            body: `Fixed <sup>[[fixed](${urlOf(MIDDLE, "src/b.ts")})]</sup>.`,
        });
    });

    test("an unresolved token is a problem with the item id, its line and the field", async () => {
        const judgements = parseJudgements(fileWith("Fixed {{fixed src/none.ts}}."));
        const result = await expandJudgementsFixLinks(judgements, async () => context());

        expect(result.problems).toEqual([
            {
                id: "T01",
                line: 9,
                message:
                    "Proposed draft reply: {{fixed src/none.ts}}: src/none.ts is changed in no commit of !42; write the path from the repository root",
            },
        ]);
        expect(checkLines({ warnings: [], errors: result.problems })).toEqual([
            "✗  T01 (line 9): Proposed draft reply: {{fixed src/none.ts}}: src/none.ts is changed in no commit of !42; write the path from the repository root",
        ]);
    });

    test("the line of an unresolved token is its own line in the file, after blank lines too", async () => {
        const later = parseJudgements(fileWith("First line.\n\nFixed {{fixed src/none.ts}}."));
        const afterBlank = parseJudgements(fileWith("\nFixed {{fixed src/none.ts}}."));
        const lines = async (judgements: ReturnType<typeof parseJudgements>) =>
            (await expandJudgementsFixLinks(judgements, async () => context())).problems.map((problem) => problem.line);

        expect(await lines(later)).toEqual([11]);
        expect(await lines(afterBlank)).toEqual([10]);
    });

    test("a text left as plain lines reports its own line, also when it replaces an earlier fenced copy", async () => {
        const plain = (reply: string) => fileWith("X").replace("```markdown\nX\n```", reply);
        const lines = async (text: string) =>
            (await expandJudgementsFixLinks(parseJudgements(text), async () => context())).problems.map(
                (problem) => problem.line
            );

        expect(await lines(plain("Fixed {{fixed src/none.ts}}."))).toEqual([8]);
        expect(await lines(plain("First line.\n\nFixed {{fixed src/none.ts}}."))).toEqual([10]);
        expect(
            await lines(
                `${fileWith("Old {{fixed src/none.ts}}.")}\n- Proposed draft reply:\n\nNew {{fixed src/none.ts}}.`
            )
        ).toEqual([13]);
    });
});

describe("review check on the hand-made forms", () => {
    test("a wiki link form is an error, for fixed and for test", () => {
        for (const label of ["fixed", "test"]) {
            const result = checkOf(`Done [[${label}]](https://gitlab.example.com/acme/widgets/-/merge_requests/42).`);

            expect(result.errors).toHaveLength(1);
            expect(result.errors[0]).toMatchObject({ id: "T01", line: 3 });
            expect(result.errors[0].message).toContain("wiki link in GitLab");
        }
    });

    test("a link labelled fixed or test that targets a bare commit page is an error", () => {
        const bare = `https://gitlab.example.com/acme/widgets/-/commit/${MIDDLE}`;

        for (const text of [
            `<sup>[[fixed](${bare})]</sup>`,
            `[test](${bare}?view=parallel)`,
            `[fixed](${bare.replace("/commit/", "/commits/")})`,
            `[fixed](${bare} "Fix")`,
            `[test](<${bare}> 'Fix')`,
            `[fixed](${bare} (Fix))`,
        ]) {
            const result = checkOf(`Done ${text}.`);

            expect(result.errors).toHaveLength(1);
            expect(result.errors[0].message).toContain("bare commit page");
        }
    });

    test("the right form and a plain commit link with another label pass", () => {
        const right = fixLink({
            host: "https://gitlab.example.com",
            project: "acme/widgets",
            iid: 42,
            sha: MIDDLE,
            path: "src/a.ts",
            label: "fixed",
        });
        const commit = `https://gitlab.example.com/acme/widgets/-/commit/${MIDDLE}`;

        expect(checkOf(`Done ${right}.`).errors).toEqual([]);
        expect(checkOf(`See [the commit](${commit}).`).errors).toEqual([]);
        expect(wrongFixLinkForms(right)).toEqual([]);
    });
});
