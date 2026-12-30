import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { env } from "@genesiscz/utils/env";
import { isInTemporaryFolder } from "@genesiscz/utils/fs/temp-folder";
import { defaultRmConfig } from "@genesiscz/utils/rm/config";
import { sharedTrashRoot } from "@genesiscz/utils/rm/paths";
import { sweepOrphans } from "@genesiscz/utils/rm/trash";
import { TEST_RUNTIME_FLAG } from "@genesiscz/utils/test-process";
import { isTestFile } from "./test-signals";
import { unprotectedTestRun } from "./unprotected-test-run";
import { userHome } from "./user-home";

const ROOT = join(import.meta.dir, "..", "..", "..");
const NO_SIGNAL = { NODE_ENV: "production", [TEST_RUNTIME_FLAG]: undefined, VITEST: undefined };
const folder = mkdtempSync(join(tmpdir(), "test-protection-"));

afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("the home of a test process", () => {
    test("is an empty folder when GENESIS_TOOLS_HOME is missing, and the same one on each call", async () => {
        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: undefined }, () => {
            const home = env.tools.getHome();

            expect(home).not.toBe(homedir());
            expect(isInTemporaryFolder(home)).toBe(true);
            expect(env.tools.getHome()).toBe(home);
        });
    });

    test("covers the other data roots that fall back to the home", async () => {
        const missing = { GROK_HOME: undefined, T3CODE_HOME: undefined, GENESIS_TOOLS_APP_HOME: undefined };

        await env.testing.withOverrides(missing, () => {
            for (const path of [env.grok.getHome(), env.t3.getHome(), env.tools.getAppHome()]) {
                expect(isInTemporaryFolder(path)).toBe(true);
            }
        });
    });

    test("is the user's home for a normal program, and for a live test that asks for it", async () => {
        await env.testing.withOverrides(NO_SIGNAL, () => expect(userHome("/srv/app/worker.ts")).toBe(homedir()));
        await env.testing.withOverrides({ GENESIS_TOOLS_TEST_ALLOW_REAL_HOME: "1" }, () =>
            expect(userHome()).toBe(homedir())
        );
    });

    test("is the home that a test names itself in HOME", async () => {
        const named = join(folder, "named-home");

        await env.testing.withOverrides({ HOME: named }, () => {
            expect(env.paths.getHome()).toBe(named);
            expect(userHome()).toBe(named);
        });
        expect(env.paths.getHome()).not.toBe(homedir());
    });

    test("vitest counts as a test runner, whose entrypoint is no test file", async () => {
        await env.testing.withOverrides({ ...NO_SIGNAL, VITEST: "true" }, () =>
            expect(userHome("/srv/node_modules/vitest/vitest.mjs")).not.toBe(homedir())
        );
    });
});

describe("a run without the test preload", () => {
    const facts = { entrypoint: import.meta.path, preloaded: false, root: ROOT };

    test("knows every file name that bun runs as a test", () => {
        const names = ["a.test.ts", "a_test.ts", "a.spec.tsx", "a_spec.js", "a.test.mts", "a_test.cjs"];
        expect(names.filter((name) => !isTestFile(`/srv/app/${name}`))).toEqual([]);
        expect(["test.ts", "latest.ts", "a-test.ts", "a.test.json"].filter(isTestFile)).toEqual([]);
    });

    test("is refused with the command that works", () => {
        const refusal = unprotectedTestRun(facts);

        expect(refusal).toContain("REFUSED: src/utils/env/test-protection.test.ts");
        expect(refusal).toContain("bun run test src/utils/env/test-protection.test.ts");
    });

    test("is no matter of a preloaded process, of a program, or of another repository's test", () => {
        const foreign = join(folder, "a.test.ts");
        writeFileSync(foreign, "");

        expect(unprotectedTestRun({ ...facts, preloaded: true })).toBeNull();
        expect(unprotectedTestRun({ ...facts, entrypoint: join(ROOT, "src/rm/index.ts") })).toBeNull();
        expect(unprotectedTestRun({ ...facts, entrypoint: foreign })).toBeNull();
    });

    // The accident of 2026-12-29, with a file of its own: `--version` ran every test below the folder. HOME is a
    // throwaway here, so a guard that fails hurts nobody.
    test("bun test in a subfolder ends before the first test and writes nothing", () => {
        const home = join(folder, "accident-home");
        mkdirSync(home);
        const { NODE_ENV: _node, [TEST_RUNTIME_FLAG]: _flag, GENESIS_TOOLS_HOME: _home, ...rest } = env.getProcessEnv();
        const run = Bun.spawnSync([process.execPath, "test", "./envVariables.test.ts"], {
            cwd: import.meta.dir,
            env: { ...rest, HOME: home, NODE_ENV: "development" },
            stdout: "pipe",
            stderr: "pipe",
            timeout: 30_000,
        });
        const output = run.stdout.toString() + run.stderr.toString();

        expect(output).toContain("REFUSED");
        expect(output).not.toContain("(pass)");
        expect(run.exitCode).toBe(1);
        expect([...new Bun.Glob(".genesis-tools/**").scanSync({ cwd: home, dot: true })]).toEqual([]);
    });

    test("the bunfig of each sub-project has the preloads of the root, and the mark is the first", async () => {
        const preloads = async (path: string) => {
            const config: { test: { preload: string[] } } = await import(join(ROOT, path));
            return config.test.preload.map((entry) => resolve(ROOT, dirname(path), entry));
        };
        const root = await preloads("bunfig.toml");

        expect(root[0]).toEndWith("preload-test-mark.ts");
        expect(await preloads("DevDashboard/mobile/bunfig.toml")).toEqual(root);
        expect(await preloads("DevDashboard/cloud/web/bunfig.toml")).toEqual(root);
    });
});

describe("a child or a worker that names no environment", () => {
    const PRINT = "console.log(process.env.GENESIS_TOOLS_HOME ?? 'none')";
    const home = () => env.tools.getHome();

    test("gets the sandbox home from Bun.spawnSync and Bun.spawn, in both call forms", async () => {
        const command = [process.execPath, "-e", PRINT];
        // lint-rules-ignore: a call without env is what this test is about
        const child = Bun.spawn(command, { stdout: "pipe" });

        // lint-rules-ignore: a call without env is what this test is about
        expect(Bun.spawnSync(command).stdout.toString().trim()).toBe(home());
        // lint-rules-ignore: a call without env is what this test is about
        expect(Bun.spawnSync({ cmd: command }).stdout.toString().trim()).toBe(home());
        expect((await new Response(child.stdout).text()).trim()).toBe(home());
    });

    test("keeps the environment that the caller names", () => {
        const child = Bun.spawnSync([process.execPath, "-e", PRINT], { env: { PATH: process.env.PATH } });
        expect(child.stdout.toString().trim()).toBe("none");
    });

    test("gets it in a worker", async () => {
        const file = join(folder, "worker.ts");
        writeFileSync(file, "postMessage(process.env.GENESIS_TOOLS_HOME ?? 'none');");
        const worker = new Worker(file);
        const seen = await new Promise((resolve) => {
            worker.onmessage = (event) => resolve(event.data);
        });
        worker.terminate();

        expect(seen).toBe(home());
    });
});

describe("a home in a temporary folder", () => {
    test("is recognised through links and before it exists, and a home elsewhere is none", () => {
        expect(isInTemporaryFolder(join(folder, "not", "there"))).toBe(true);
        expect(isInTemporaryFolder("/tmp/a-sandbox/home")).toBe(true);
        expect(isInTemporaryFolder(join(parse(ROOT).root, "srv", "alice", ".genesis-tools", "logs"))).toBe(false);
        expect(isInTemporaryFolder("/tmp")).toBe(false);
    });

    // The child carries no test signal and names no opt-out, as a program does that somebody starts on a sandbox home.
    // A claim file beside the log is the first thing that a started pass leaves behind.
    test("starts no daily pass, and gets no named program that somebody deletes with it", () => {
        const home = join(folder, "program-home");
        const code =
            'const { logger } = await import("@genesiscz/utils/logger"); logger.info("a line");' +
            'const { namedBunExecPath } = await import("@genesiscz/utils/cli/bun-link"); console.log(namedBunExecPath("x"));';
        const child = Bun.spawnSync([process.execPath, "-e", code], {
            cwd: ROOT,
            env: { PATH: process.env.PATH, HOME: home, TMPDIR: folder, GENESIS_TOOLS_HOME: home },
            stdout: "pipe",
            stderr: "pipe",
        });
        const files = [...new Bun.Glob("**").scanSync({ cwd: join(home, ".genesis-tools"), dot: true })];

        expect(child.exitCode, child.stderr.toString()).toBe(0);
        expect(files.some((name) => /^logs\/\d{4}-\d\d-\d\d\.log$/.test(name))).toBe(true);
        expect(files.filter((name) => name.includes("daily-compress"))).toEqual([]);

        // Only macOS checks a program file after its start, so only there the name is left out.
        if (process.platform === "darwin") {
            expect(existsSync(join(home, ".genesis-tools", "bin"))).toBe(false);
            expect(child.stdout.toString().trim()).toBe(process.execPath);
        }
    });
});

describe("the trash of a sandbox home", () => {
    test("lies inside that home, never in the user's trash", () => {
        const root = defaultRmConfig().trashRoot;

        expect(root).toStartWith(env.tools.getHome());
        expect(root).not.toBe(sharedTrashRoot());
    });

    test("a sandbox with the user's saved trash root sweeps nothing there", async () => {
        const config = { ...defaultRmConfig(), trashRoot: sharedTrashRoot() };
        const swept = await sweepOrphans({ config });

        expect({ batches: swept.batches, items: swept.items }).toEqual({ batches: 0, items: 0 });
    });
});
