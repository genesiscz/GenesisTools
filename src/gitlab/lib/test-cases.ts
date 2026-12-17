/**
 * The cases the tests around an MR's change say they cover: the `it` and `test` titles of each
 * changed test file and of the test that sits next to a changed source file. The reviewer reads
 * them as a table and looks for the case that is not in it.
 */

import type { PrReviewFacts } from "@app/gitlab/lib/pr-review";
import { changedSourceFiles, moduleStem } from "@app/gitlab/lib/source-files";
import type { BlockInput } from "@genesiscz/utils/json2md";
import type { TestTitle } from "@genesiscz/utils/ts/source";

export interface TestFileCases {
    /** The test file, a repository path. */
    path: string;
    /** The MR changes the test file itself. */
    changed: boolean;
    /** The changed source files it sits next to. */
    covers: string[];
    /** Null when the file could not be read. */
    cases: TestTitle[] | null;
}

export interface TestCasesFacts {
    tests: TestFileCases[];
    /** Changed source files with no test file next to them. */
    untested: string[];
}

/**
 * A repository file's text at one commit, read from git's object store: a dirty worktree or a checkout
 * that moves during the run cannot change it. Null when the commit has no such file or it cannot be read.
 */
export function revisionReader(checkout: string, sha: string): (path: string) => string | null {
    return (path) => {
        const result = Bun.spawnSync(["git", "-C", checkout, "cat-file", "blob", `${sha}:${path}`], {
            stdout: "pipe",
            stderr: "pipe",
        });

        return result.exitCode === 0 ? result.stdout.toString("utf-8") : null;
    };
}

export async function collectTestCases(
    facts: Pick<PrReviewFacts, "files" | "testPaths">,
    read: (path: string) => string | null
): Promise<TestCasesFacts> {
    const sources = changedSourceFiles(facts.files);

    if (facts.testPaths.length === 0) {
        return { tests: [], untested: sources };
    }

    // The TypeScript parser loads in about 90 ms, so only a run that reads a test file pays for it.
    const { testTitles } = await import("@genesiscz/utils/ts/source");
    const inDiff = new Set(facts.files.filter((file) => file.status !== "deleted").map((file) => file.path));
    const tests = facts.testPaths.map((path): TestFileCases => {
        const text = read(path);

        return {
            path,
            changed: inDiff.has(path),
            covers: sources.filter((source) => moduleStem(source) === moduleStem(path)),
            cases: text === null ? null : testTitles(path, text),
        };
    });
    const covered = new Set(tests.flatMap((test) => test.covers));

    return { tests, untested: sources.filter((source) => !covered.has(source)) };
}

const caseLine = (found: TestTitle): string =>
    found.state === "runs" ? found.title : `${found.title} (${found.state})`;

function testFileBlocks(test: TestFileCases, link: (path: string) => string): BlockInput {
    const count = test.cases === null ? "not read" : `${test.cases.length} case(s)`;
    const next = test.covers.length > 0 ? ` · next to ${test.covers.map((path) => `\`${path}\``).join(", ")}` : "";
    const cases =
        test.cases === null
            ? "The file could not be read in the worktree."
            : test.cases.length > 0
              ? { code: { content: test.cases.map(caseLine).join("\n"), language: "text" } }
              : "No `it` or `test` call was found.";

    return [
        { h3: `\`${test.path}\` · ${test.changed ? "changed in this MR" : "not changed"} · ${count}` },
        `${link(test.path)}${next}`,
        cases,
    ];
}

/**
 * The "Covered cases" section of the review report. `link` turns a repository path into the
 * report's file link. Facts saved before the section existed carry no `testCases` and give nothing.
 */
export function testCaseBlocks(
    testCases: TestCasesFacts | null | undefined,
    link: (path: string) => string
): BlockInput {
    if (testCases === undefined) {
        return [];
    }

    if (testCases === null) {
        return [
            { h2: "Covered cases" },
            "Not read: the test titles come from a worktree that is at the MR head, and there is none. See the worktree line at the top.",
        ];
    }

    if (testCases.tests.length === 0 && testCases.untested.length === 0) {
        return [];
    }

    return [
        { h2: "Covered cases" },
        "The `it` and `test` titles of each changed test file and of the test next to a changed source file. Read them as the table of cases the author covered, then look for the case that is not in it.",
        testCases.tests.map((test) => testFileBlocks(test, link)),
        testCases.untested.length > 0
            ? [
                  { h3: "Changed source files with no test next to them" },
                  { ul: testCases.untested.map((path) => `\`${path}\``) },
              ]
            : [],
    ];
}
