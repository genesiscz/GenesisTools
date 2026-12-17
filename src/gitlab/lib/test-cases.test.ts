import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DiffFile, PrReviewFacts } from "@app/gitlab/lib/pr-review";
import { renderPrReviewMarkdown } from "@app/gitlab/lib/pr-review-output";
import { changedSourceFiles, moduleStem } from "@app/gitlab/lib/source-files";
import { collectTestCases, revisionReader, type TestCasesFacts, testCaseBlocks } from "@app/gitlab/lib/test-cases";
import { json2md } from "@genesiscz/utils/json2md";

function changed(path: string, over: Partial<DiffFile> = {}): DiffFile {
    return {
        path,
        oldPath: path,
        status: "modified",
        binary: false,
        additions: 1,
        deletions: 0,
        hunks: [],
        truncated: false,
        ...over,
    };
}

const FORM_TEST = [
    'describe("Form", () => {',
    '    it("shows the account field for a transfer", () => {});',
    '    it.skip("hides it for a card", () => {});',
    "});",
].join("\n");

const Cases: TestCasesFacts = {
    tests: [
        {
            path: "src/Form.test.tsx",
            changed: true,
            covers: ["src/Form.tsx"],
            cases: [
                { title: "Form › shows the account field for a transfer", state: "runs" },
                { title: "Form › hides it for a card", state: "skipped" },
            ],
        },
        { path: "src/util.spec.ts", changed: false, covers: ["src/util.ts"], cases: [] },
        { path: "src/gone.test.ts", changed: false, covers: [], cases: null },
    ],
    untested: ["src/bare.ts"],
};

describe("changed source files", () => {
    test("a module with a content change counts; a test, a mock, a declaration, a deleted file and a pure move do not", () => {
        expect(
            changedSourceFiles([
                changed("src/Form.tsx"),
                changed("src/Form.test.tsx"),
                changed("e2e/pay.spec.ts"),
                changed("src/__mocks__/api.ts"),
                changed("src/__tests__/helpers.ts"),
                changed("src/types.d.ts"),
                changed("README.md"),
                changed("package.json"),
                changed("src/old.ts", { status: "deleted", additions: 0, deletions: 9 }),
                changed("src/moved.ts", { status: "renamed", oldPath: "src/before.ts", additions: 0 }),
                changed("src/renamed.mts", { status: "renamed", oldPath: "src/was.mts", deletions: 2 }),
                changed("src/huge.js", { additions: 0, truncated: true }),
            ])
        ).toEqual(["src/Form.tsx", "src/renamed.mts", "src/huge.js"]);
    });

    test("a test has the stem of the source it sits next to", () => {
        expect(moduleStem("src/Form.test.tsx")).toBe(moduleStem("src/Form.tsx"));
        expect(moduleStem("src/util.spec.ts")).toBe("src/util");
        expect(moduleStem("src/Form.tsx")).not.toBe(moduleStem("src/FormField.tsx"));
    });
});

describe("collectTestCases", () => {
    test("each test file gets its titles, whether the MR changes it, and the changed source it sits next to", async () => {
        const texts = new Map([
            ["src/Form.test.tsx", FORM_TEST],
            ["src/util.spec.ts", "const nothing = 1;"],
        ]);

        const cases = await collectTestCases(
            {
                files: [
                    changed("src/Form.tsx"),
                    changed("src/Form.test.tsx"),
                    changed("src/util.ts"),
                    changed("src/bare.ts"),
                ],
                testPaths: ["src/Form.test.tsx", "src/gone.test.ts", "src/util.spec.ts"],
            },
            (path) => texts.get(path) ?? null
        );

        expect(cases).toEqual({
            tests: [Cases.tests[0], Cases.tests[2], Cases.tests[1]],
            untested: ["src/bare.ts"],
        });
    });

    test("with no test file every changed source file is listed as untested", async () => {
        const read = () => {
            throw new Error("nothing to read");
        };

        expect(
            await collectTestCases({ files: [changed("src/a.ts"), changed("notes.md")], testPaths: [] }, read)
        ).toEqual({ tests: [], untested: ["src/a.ts"] });
    });

    test("revisionReader reads the committed text, ignores uncommitted edits, and gives null for a file that is not there or cannot be read", () => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), "gt-gitlab-test-cases-")));
        const git = (...args: string[]) =>
            spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-C", dir, ...args], {
                encoding: "utf8",
                env: process.env,
            });
        git("init", "-q", "-b", "main");
        mkdirSync(join(dir, "src"));
        writeFileSync(join(dir, "src/Form.test.tsx"), FORM_TEST);
        git("add", "-A");
        git("commit", "-q", "-m", "init");
        const sha = git("rev-parse", "HEAD").stdout.trim();
        writeFileSync(join(dir, "src/Form.test.tsx"), 'it("only in the worktree", () => {});');

        const read = revisionReader(dir, sha);

        expect(read("src/Form.test.tsx")).toBe(FORM_TEST);
        expect(read("src/none.test.ts")).toBeNull();
        expect(read("src")).toBeNull();
        expect(revisionReader(dir, "0".repeat(40))("src/Form.test.tsx")).toBeNull();
    });
});

describe("the Covered cases section of the review report", () => {
    const link = (path: string) => `[${path}](/repo/${path})`;

    test("one block per test file with its cases, and the changed source files with no test", () => {
        expect(json2md(testCaseBlocks(Cases, link))).toBe(
            [
                "## Covered cases",
                "",
                "The `it` and `test` titles of each changed test file and of the test next to a changed source file. Read them as the table of cases the author covered, then look for the case that is not in it.",
                "",
                "### `src/Form.test.tsx` · changed in this MR · 2 case(s)",
                "",
                "[src/Form.test.tsx](/repo/src/Form.test.tsx) · next to `src/Form.tsx`",
                "",
                "```text",
                "Form › shows the account field for a transfer",
                "Form › hides it for a card (skipped)",
                "```",
                "",
                "### `src/util.spec.ts` · not changed · 0 case(s)",
                "",
                "[src/util.spec.ts](/repo/src/util.spec.ts) · next to `src/util.ts`",
                "",
                "No `it` or `test` call was found.",
                "",
                "### `src/gone.test.ts` · not changed · not read",
                "",
                "[src/gone.test.ts](/repo/src/gone.test.ts)",
                "",
                "The file could not be read in the worktree.",
                "",
                "### Changed source files with no test next to them",
                "",
                "- `src/bare.ts`",
                "",
            ].join("\n")
        );
    });

    test("no worktree at the MR head says so; facts saved before the section, and an MR with no source change, give nothing", () => {
        expect(json2md(testCaseBlocks(null, link))).toContain(
            "## Covered cases\n\nNot read: the test titles come from a worktree"
        );
        expect(json2md(testCaseBlocks(undefined, link)).trim()).toBe("");
        expect(json2md(testCaseBlocks({ tests: [], untested: [] }, link)).trim()).toBe("");
    });

    test("the report prints the section between the gates and the files", () => {
        const facts: PrReviewFacts = {
            provider: "gitlab",
            host: "https://gitlab.invalid",
            project: "acme/widgets",
            iid: 7,
            title: "Show the account field",
            author: "carol",
            webUrl: "https://gitlab.invalid/acme/widgets/-/merge_requests/7",
            sourceBranch: "feature/7",
            targetBranch: "main",
            baseSha: "b".repeat(40),
            startSha: "b".repeat(40),
            headSha: "a".repeat(40),
            repoPath: null,
            worktree: null,
            worktreeHead: null,
            diffSource: "api",
            files: [changed("src/Form.tsx")],
            discussions: [],
            drafts: [],
            removedModules: [],
            impact: null,
            impactScanned: 0,
            gates: [],
            gateRunner: "list",
            testPaths: ["src/Form.test.tsx"],
            testCases: Cases,
            warnings: [],
        };
        const report = renderPrReviewMarkdown(facts);
        const section = report.indexOf("## Covered cases");

        expect(section).toBeGreaterThan(report.indexOf("## Open MRs this one affects"));
        expect(section).toBeLessThan(report.indexOf("## Files"));
        expect(report).toContain("`src/Form.test.tsx:1` · next to `src/Form.tsx`");
        expect(renderPrReviewMarkdown({ ...facts, testCases: undefined })).not.toContain("Covered cases");
    });
});
