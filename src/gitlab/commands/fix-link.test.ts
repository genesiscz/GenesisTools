import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { registerFixLink } from "@app/gitlab/commands/fix-link";
import { mergeConfig, NEUTRAL_CONFIG } from "@app/gitlab/lib/config";
import {
    baseRoutes,
    FAKE_HOST,
    FAKE_PROJECT,
    FAKE_PROJECT_ID,
    FAKE_TOKEN,
    FakeGitLab,
    fakeConfig,
    installFakeConfig,
    PROJECT_API,
    scoped,
    startFakeRuntime,
    stopFakeRuntime,
} from "@app/gitlab/lib/fake-gitlab";
import { env } from "@genesiscz/utils/env";
import { Command } from "commander";

beforeAll(async () => {
    await installFakeConfig();
    startFakeRuntime();
});

afterAll(() => {
    stopFakeRuntime();
});

beforeEach(() => {
    env.testing.set("GITLAB_TOKEN", FAKE_TOKEN);
    fakeConfig.current = mergeConfig({}, NEUTRAL_CONFIG);
});

afterEach(() => {
    env.testing.unset("GITLAB_TOKEN");
    process.exitCode = 0;
});

const sha = (prefix: string): string => prefix.padEnd(40, "0");
const MERGE = sha("e0e0e0e");
const NEWEST = sha("a1a1a1a");
const OLDER = sha("f01b5af");
const PARENT = sha("99999");

function mrFake(projectApi = PROJECT_API): FakeGitLab {
    const fake = baseRoutes(new FakeGitLab());
    const changed = (...paths: string[]) => paths.map((path) => ({ old_path: path, new_path: path }));

    fake.get(`${projectApi}/merge_requests/7/commits`, [
        { id: MERGE, parent_ids: [NEWEST, PARENT] },
        { id: NEWEST, parent_ids: [OLDER] },
        { id: OLDER, parent_ids: [PARENT] },
    ]);
    fake.get(`${projectApi}/repository/commits/${MERGE}/diff`, changed("src/a.ts", "src/a.test.ts", "src/other.ts"));
    fake.get(`${projectApi}/repository/commits/${NEWEST}/diff`, changed("src/a.ts"));
    fake.get(`${projectApi}/repository/commits/${OLDER}/diff`, changed("src/a.ts", "src/a.test.ts"));

    return fake;
}

async function run(fake: FakeGitLab, ...args: string[]): Promise<string> {
    const project = args.includes("--project") ? [] : ["--project", FAKE_PROJECT];
    const { stdout } = await scoped(fake, async () => {
        const program = new Command();
        program.exitOverride();
        registerFixLink(program.command("pr"));
        await program.parseAsync(["pr", "fix-link", "7", ...args, "--host", FAKE_HOST, ...project], {
            from: "user",
        });
    });

    return stdout;
}

const linkOf = (commit: string, path: string, label: string): string =>
    `<sup>[[${label}](${FAKE_HOST}/${FAKE_PROJECT}/-/merge_requests/7/diffs?commit_id=${commit}&file_path=${encodeURIComponent(path)}#${createHash("sha1").update(path).digest("hex")})]</sup>\n`;

describe("gitlab pr <iid> fix-link", () => {
    test("prints the link at the newest commit of the MR that changes the file, skipping a merge commit", async () => {
        const fake = mrFake();

        expect(await run(fake, "src/a.ts")).toBe(linkOf(NEWEST, "src/a.ts", "fixed"));
        expect(fake.calls("GET", `${PROJECT_API}/repository/commits/${MERGE}`)).toEqual([]);
    });

    test("--test labels the link test, and --commit takes a sha prefix", async () => {
        expect(await run(mrFake(), "src/a.test.ts", "--test")).toBe(linkOf(OLDER, "src/a.test.ts", "test"));
        expect(await run(mrFake(), "src/a.ts", "--commit", "f01b5af")).toBe(linkOf(OLDER, "src/a.ts", "fixed"));
    });

    test("a numeric --project links to the project's namespace path, not to its id", async () => {
        const byId = `/projects/${FAKE_PROJECT_ID}`;
        const fake = mrFake(byId).get(byId, { id: FAKE_PROJECT_ID, path_with_namespace: FAKE_PROJECT });

        expect(await run(fake, "src/a.ts", "--project", String(FAKE_PROJECT_ID))).toBe(
            linkOf(NEWEST, "src/a.ts", "fixed")
        );
    });

    test("a file no commit of the MR changes, and a sha that is not in the MR, are errors", async () => {
        await expect(run(mrFake(), "src/other.ts")).rejects.toThrow(
            "src/other.ts is changed in no commit of !7; write the path from the repository root"
        );
        await expect(run(mrFake(), "src/a.ts", "--commit", "deadbee")).rejects.toThrow("deadbee is not a commit of !7");
        await expect(run(mrFake(), "src/a.test.ts", "--commit", "a1a1a1a")).rejects.toThrow(
            "src/a.test.ts is not changed in commit a1a1a1a000 of !7"
        );
    });
});
