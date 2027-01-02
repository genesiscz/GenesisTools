import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { keptBin } from "@genesiscz/utils/test/kept-executable";
import { skip } from "@genesiscz/utils/test/skip";

/** Answers "gh api <path> --jq <program>" from files, through the real jq, so the two queries of the script run. */
const GH = `#!/bin/sh
case "$2" in
  */runs/*/jobs*) id="$(echo "$2" | cut -d/ -f6)"; file="$GH_ANSWERS/jobs-$id.json" ;;
  *) file="$GH_ANSWERS/runs.json" ;;
esac
[ -f "$file" ] || { echo "gh: HTTP 502" >&2; exit 1; }
exec jq -r "$4" "$file"
`;

type Step = "success" | "skipped" | "no such step";

interface Run {
    sha: string;
    parts: Step[];
}

const part = (index: number, passed: Step) => ({
    name: `test (ubuntu-latest, 7, ${index + 1}, 2)`,
    // What GitHub says also for a run with failing tests: the test step is "continue-on-error".
    conclusion: "success",
    steps: [
        { name: "Run tests (affected or full discovery)", conclusion: "success" },
        ...(passed === "no such step" ? [] : [{ name: "Tests passed", conclusion: passed }]),
    ],
});

/** The base for these push runs, newest first. Null: GitHub does not answer. */
function baseFor(runs: Run[] | null): { base: string; code: number; said: string } {
    const answers = mkdtempSync(join(tmpdir(), "clean-base-"));

    if (runs) {
        const list = runs.map(({ sha }, id) => ({ id: id + 1, head_sha: sha, conclusion: "success" }));
        writeFileSync(join(answers, "runs.json"), SafeJSON.stringify({ workflow_runs: list }));

        for (const [id, { parts }] of runs.entries()) {
            const jobs = [
                { name: "checks", conclusion: "success", steps: [] },
                ...parts.map((step, at) => part(at, step)),
            ];
            writeFileSync(join(answers, `jobs-${id + 1}.json`), SafeJSON.stringify({ jobs }));
        }
    }

    const child = Bun.spawnSync(["bash", join(import.meta.dir, "clean-base.sh"), "master"], {
        env: {
            ...process.env,
            PATH: `${keptBin({ gh: GH })}:${process.env.PATH}`,
            GH_ANSWERS: answers,
            GITHUB_REPOSITORY: "example/repo",
        },
    });
    return { base: child.stdout.toString().trim(), code: child.exitCode, said: child.stderr.toString() };
}

describe.skipIf(skip.onWindows)("the commit that a push is compared with", () => {
    test("is the newest one whose tests all passed, in every part", () => {
        const parts: Step[] = ["success", "success"];
        expect(
            baseFor([
                { sha: "ccc", parts },
                { sha: "bbb", parts },
            ]).base
        ).toBe("ccc");
    });

    test("is never a run with one failing test, although GitHub calls that run a success", () => {
        const { base, said } = baseFor([
            { sha: "ddd", parts: ["success", "skipped"] },
            { sha: "ccc", parts: ["skipped", "success"] },
            { sha: "bbb", parts: ["success", "success"] },
        ]);
        expect(base).toBe("bbb");
        expect(said).toContain("run 1 of ddd is no base");
    });

    test("is nothing when no run is clean or has tests, when they are older than the step, and when GitHub does not answer", () => {
        const none = { base: "", code: 0 };
        expect(baseFor([{ sha: "ddd", parts: ["skipped", "skipped"] }])).toMatchObject(none);
        expect(baseFor([{ sha: "ddd", parts: ["no such step", "no such step"] }])).toMatchObject(none);
        expect(baseFor([{ sha: "ddd", parts: [] }])).toMatchObject(none);
        expect(baseFor([])).toMatchObject(none);
        expect(baseFor(null)).toMatchObject(none);
    });

    test("is read from a step that ci.yml has, and no job reads the commit before the push", () => {
        const workflow = readFileSync(join(import.meta.dir, "../../.github/workflows/ci.yml"), "utf8");
        expect(workflow).toContain("      - name: Tests passed\n        if: steps.tests.outcome == 'success'\n");
        expect(workflow).not.toMatch(/\{\{[^}]*event\.before/);
    });
});

describe.skipIf(skip.onWindows)("a base that is not the parent of the push", () => {
    const git = (cwd: string, ...args: string[]) => {
        const identity = ["core.hooksPath=/dev/null", "user.name=Fixture", "user.email=fixture@example.com"];
        const child = Bun.spawnSync(["git", ...identity.flatMap((setting) => ["-c", setting]), ...args], {
            cwd,
            env: process.env,
        });
        expect(child.exitCode, child.stderr.toString()).toBe(0);
        return child.stdout.toString().trim();
    };

    /** What test-changed.sh starts in place of "bun test". */
    const selectFrom = (base: string, cwd: string) => {
        const bun = keptBin({ bun: '#!/bin/sh\nprintf "%s\\n" "$*"\necho "[test] suite complete (exit 0)"\n' });
        const child = Bun.spawnSync(["bash", join(import.meta.dir, "test-changed.sh"), base], {
            cwd,
            env: { ...process.env, PATH: `${bun}:${process.env.PATH}`, TEST_SHARD: "" },
        });
        expect(child.exitCode, child.stderr.toString()).toBe(0);
        return child.stdout.toString();
    };

    /** A clone as CI makes it, two commits deep, of a branch with four. */
    const shallow = () => {
        const root = mkdtempSync(join(tmpdir(), "clean-base-clone-"));
        const origin = join(root, "origin");
        mkdirSync(origin);
        git(origin, "init", "-q", "-b", "master");
        git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
        const commits = ["one", "two", "three", "four"].map((name) => {
            writeFileSync(join(origin, `${name}.ts`), "export {};\n");
            git(origin, "add", ".");
            git(origin, "commit", "-qm", name);
            return git(origin, "rev-parse", "HEAD");
        });
        git(root, "clone", "-q", "--depth", "2", `file://${origin}`, "clone");
        return { origin, clone: join(root, "clone"), first: commits[0] ?? "" };
    };

    test("is fetched when it lies deeper than the clone, and every file since then counts", () => {
        const { clone, first } = shallow();
        expect(Bun.spawnSync(["git", "cat-file", "-e", first], { cwd: clone, env: process.env }).exitCode).not.toBe(0);
        expect(selectFrom(first, clone)).not.toContain("full test suite");
        expect(git(clone, "diff", "--name-only", first, "HEAD").split("\n").sort()).toEqual([
            "four.ts",
            "three.ts",
            "two.ts",
        ]);
    });

    test("that nobody has any more runs everything", () => {
        expect(selectFrom("1".repeat(40), shallow().clone)).toContain("full test suite: comparison base unavailable");
    });

    test("that is no ancestor, after a forced push, still counts every file that differs from it", () => {
        const { origin, clone } = shallow();
        git(origin, "checkout", "-q", "--orphan", "other");
        git(origin, "rm", "-q", "--cached", "three.ts");
        git(origin, "commit", "-qm", "another history");
        const other = git(origin, "rev-parse", "HEAD");
        expect(selectFrom(other, clone)).not.toContain("full test suite");
        expect(git(clone, "diff", "--name-only", other, "HEAD")).toBe("three.ts");
    });
});
