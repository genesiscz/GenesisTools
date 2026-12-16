import { existsSync, realpathSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { env } from "@genesiscz/utils/env";
import { copyRepoTree } from "@genesiscz/utils/git/test-repo";

import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { TEST_RUNTIME_FLAG } from "@genesiscz/utils/test-process";
export const FIXED_HISTORY_NOW = "2026-08-15T12:00:00.000Z";

export interface HistoryFixtureWorld {
    root: string;
    home: string;
    sources: {
        claude: string;
        codex: string;
        grok: string;
    };
    databases: {
        legacy: string;
        candidate: string;
    };
    git: {
        root: string;
        head: string;
    };
    now: Date;
    environment: Record<string, string>;
    assertOwnedPath(path: string): string;
    dispose(): Promise<void>;
}

function canonicalPath(path: string): string {
    const tail: string[] = [];
    let current = resolve(path);
    while (!existsSync(current)) {
        const parent = dirname(current);
        if (parent === current) {
            break;
        }
        tail.unshift(current.slice(parent.length + 1));
        current = parent;
    }

    return resolve(realpathSync(current), ...tail);
}

function assertInside(root: string, path: string): string {
    const canonicalRoot = canonicalPath(root);
    const absolute = canonicalPath(path);
    const fromRoot = relative(canonicalRoot, absolute);
    if (fromRoot === "" || (!isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`))) {
        return absolute;
    }

    throw new Error(`Path is outside fixture world: ${absolute}`);
}

function runtimeEnvironment(): Record<string, string> {
    const result: Record<string, string> = { PATH: env.get("PATH") ?? "/usr/bin:/bin" };
    // The test flag rides along so a child knows it is a test: without it, the first logging child in a fresh fixture
    // home started the daily pass there, which wrote a 128 MB disk reserve and started a metrics service that outlived
    // the run and kept the folder from being removed (23 such folders held 2.9 GB in the temp folder on 2026-12-16).
    for (const key of ["TMPDIR", "TMP", "TEMP", "SystemRoot", TEST_RUNTIME_FLAG] as const) {
        const value = env.get(key);
        if (value !== undefined) {
            result[key] = value;
        }
    }

    return result;
}

async function runGit(root: string, args: string[], environment?: Record<string, string>): Promise<string> {
    const processHandle = Bun.spawn(["git", ...args], {
        cwd: root,
        env: { ...runtimeEnvironment(), ...environment },
        stdout: "pipe",
        stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
        new Response(processHandle.stdout).text(),
        new Response(processHandle.stderr).text(),
        processHandle.exited,
    ]);
    if (exitCode !== 0) {
        throw new Error(`Fixture git command failed (${args.join(" ")}): ${stderr.trim()}`);
    }

    return stdout.trim();
}

/**
 * The invented one-commit repository, built once per process and copied into every world.
 *
 * Building it costs SIX git processes (init, two config, add, commit, rev-parse) and a
 * measured median of 77 ms, paid once per world; the five history suites create nineteen
 * worlds between them. The bytes are deterministic — fixed content, fixed identity, fixed
 * author and committer dates — so every world produced the same HEAD anyway, verified as
 * `0ceb972d8ab57210cbc1ca58c4f08ece646c27f7` on three consecutive fresh worlds. Copying it
 * costs no process and measures a median of 1 ms.
 */
let repositoryTemplate: Promise<{ path: string; head: string }> | null = null;

function fixtureRepositoryTemplate(environment: Record<string, string>): Promise<{ path: string; head: string }> {
    repositoryTemplate ??= (async () => {
        const base = await mkdtemp(join(tmpdir(), "genesis-history-fixture-template-"));
        const path = join(base, "invented-repository");
        await mkdir(path, { recursive: true });
        await writeFile(join(path, "fixture.txt"), "invented fixture repository\n", "utf8");
        // The template's own hermetic config lives beside it, so nothing here reads the
        // developer's global git config and no world's paths leak into the copied bytes.
        const templateEnvironment = { ...environment, GIT_CONFIG_GLOBAL: join(base, "no-global-git-config") };
        await runGit(path, ["init", "--quiet", "--initial-branch=main"], templateEnvironment);
        await runGit(path, ["config", "core.hooksPath", "/dev/null"], templateEnvironment);
        await runGit(path, ["config", "commit.gpgsign", "false"], templateEnvironment);
        await runGit(path, ["add", "fixture.txt"], templateEnvironment);
        await runGit(path, ["commit", "--quiet", "-m", "fixture baseline"], templateEnvironment);
        const head = await runGit(path, ["rev-parse", "HEAD"], templateEnvironment);
        process.on("exit", () => {
            rmSync(base, { recursive: true, force: true });
        });

        return { path, head };
    })();

    return repositoryTemplate;
}

export async function createFixtureWorld(
    options: { baseDirectory?: string; now?: Date } = {}
): Promise<HistoryFixtureWorld> {
    const baseDirectory = resolve(options.baseDirectory ?? tmpdir());
    await mkdir(baseDirectory, { recursive: true });
    const root = await mkdtemp(join(baseDirectory, "genesis-history-fixture-"));
    const home = join(root, "invented-home");
    const sources = {
        claude: join(home, ".claude", "projects"),
        codex: join(home, ".codex", "sessions"),
        grok: join(home, ".grok", "sessions"),
    };
    const legacyHome = join(root, "databases", "legacy-home");
    const databases = {
        legacy: genesisToolsDirIn(legacyHome, "claude-history", "index.db"),
        candidate: join(root, "databases", "candidate", "index.db"),
    };
    const git = { root: join(root, "invented-repository"), head: "" };
    const now = new Date(options.now ?? FIXED_HISTORY_NOW);

    await Promise.all([
        mkdir(sources.claude, { recursive: true }),
        mkdir(sources.codex, { recursive: true }),
        mkdir(sources.grok, { recursive: true }),
        mkdir(dirname(databases.legacy), { recursive: true }),
        mkdir(dirname(databases.candidate), { recursive: true }),
        mkdir(git.root, { recursive: true }),
    ]);
    const gitEnvironment = {
        HOME: home,
        GIT_CONFIG_GLOBAL: join(root, "no-global-git-config"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Fixture Author",
        GIT_AUTHOR_EMAIL: "fixture@example.com",
        GIT_COMMITTER_NAME: "Fixture Author",
        GIT_COMMITTER_EMAIL: "fixture@example.com",
        GIT_AUTHOR_DATE: FIXED_HISTORY_NOW,
        GIT_COMMITTER_DATE: FIXED_HISTORY_NOW,
    };
    const template = await fixtureRepositoryTemplate(gitEnvironment);
    copyRepoTree(template.path, git.root);
    git.head = template.head;

    const environment = {
        HOME: home,
        GENESIS_TOOLS_HOME: legacyHome,
        CLAUDE_CONFIG_DIR: join(home, ".claude"),
        CODEX_HOME: join(home, ".codex"),
        GROK_HOME: join(home, ".grok"),
        ANTHROPIC_API_KEY: "",
        CLAUDE_CODE_OAUTH_TOKEN: "",
        OPENAI_API_KEY: "",
        XAI_API_KEY: "",
        GIT_CONFIG_GLOBAL: join(root, "no-global-git-config"),
        TZ: "UTC",
        ...runtimeEnvironment(),
    };

    return {
        root,
        home,
        sources,
        databases,
        git,
        now,
        environment,
        assertOwnedPath: (path) => assertInside(root, path),
        async dispose() {
            assertInside(root, root);
            await rm(root, { recursive: true, force: true });
        },
    };
}
