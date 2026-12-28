import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { env } from "@genesiscz/utils/env";
import { journalHome } from "./journal";
import { prove, restorePending, runTemporarily } from "./temporary";

// Every case works in a real temporary folder, and `prove` in a real git repository. The journal home points into the
// same folder, so a pending record never reaches the real one.

// Most cases start processes; a loaded machine needs more than the default five seconds.
setDefaultTimeout(60_000);

const MODULE = path.join(import.meta.dir, "temporary.ts");
const BOM = "\uFEFF";
let root = "";
let dir = "";
let outerEnv = env.testing.snapshot();
// A run inside a git hook inherits these, and a fixture's commit would then write the outer repository.
const REPO_KEYS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"];

beforeEach(() => {
    outerEnv = env.testing.snapshot();
    for (const key of REPO_KEYS) {
        env.testing.unset(key);
    }

    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fr-temporary-")));
    dir = path.join(root, "work");
    fs.mkdirSync(dir);
    env.testing.set("FABLE_REPLACE_HOME", path.join(root, "home"));
});

afterEach(() => {
    env.testing.restore(outerEnv);

    fs.rmSync(root, { recursive: true, force: true });
});

const at = (name: string): string => path.join(dir, name);
const put = (name: string, content: string): void => {
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    fs.writeFileSync(at(name), content);
};
const bytes = (name: string): string => fs.readFileSync(at(name), "latin1");
const pending = (): string[] => {
    const folder = path.join(journalHome(), "pending");
    return fs.existsSync(folder) ? fs.readdirSync(folder).filter((f) => f.endsWith(".json")) : [];
};
const swap = (file: string, find: string, replace: string) => ({ file, ops: [{ find, replace }] });

const git = (...args: string[]): void => {
    const run = spawnSync("git", ["-c", "user.name=alice", "-c", "user.email=alice@example.com", ...args], {
        cwd: dir,
        encoding: "utf8",
        env: process.env,
    });
    if (run.status !== 0) {
        throw new Error(run.stderr);
    }
};
const commitAll = (message = "state"): void => {
    git("add", "-A");
    git("commit", "-q", "-m", message);
};
const repo = (): void => {
    git("init", "-q");
    git("config", "core.autocrlf", "false");
};

/** A second process that runs `runTemporarily`, so a test can kill it in the middle of the command. */
const startChild = async (
    run: string,
    edits: unknown[] = [{ file: "a.txt", ops: [{ find: "old", replace: "temporary" }] }]
) => {
    const script = path.join(root, "child.ts");
    fs.writeFileSync(
        script,
        `import { runTemporarily } from ${JSON.stringify(MODULE)};
await runTemporarily({ cwd: ${JSON.stringify(dir)}, run: ${JSON.stringify(run)}, edits: ${JSON.stringify(edits)} });
`
    );
    const child = spawn(process.execPath, [script], { stdio: "ignore", env: { ...process.env } });
    const exited = new Promise<string | number | null>((resolve) => {
        child.on("exit", (code, signal) => resolve(signal ?? code));
    });
    const deadline = Date.now() + 60_000;
    while (!fs.existsSync(at("started"))) {
        if (Date.now() > deadline || child.exitCode !== null) {
            throw new Error("the child never started its command");
        }

        await Bun.sleep(100);
    }

    return { child, exited };
};

/** Waits until the run has written down which process its command is: a recovery before that has nothing to stop. */
const commandRecorded = async ({ child, exited }: Awaited<ReturnType<typeof startChild>>) => {
    const deadline = Date.now() + 30_000;
    while (
        !pending().some((f) => fs.readFileSync(path.join(journalHome(), "pending", f), "utf8").includes('"command"'))
    ) {
        if (Date.now() > deadline || child.exitCode !== null) {
            child.kill("SIGKILL");
            await exited;
            throw new Error("the record never named the command");
        }

        await Bun.sleep(100);
    }
};

/** Recovery looks once and never waits, so a killed command that is still listed gives its files back at a later start. */
const recovered = async (): Promise<ReturnType<typeof restorePending>> => {
    const deadline = Date.now() + 30_000;
    for (;;) {
        const report = restorePending();
        if (Date.now() > deadline || !report.blocked.some(({ reason }) => reason.includes("is still listed"))) {
            return report;
        }

        await Bun.sleep(100);
    }
};

describe("runTemporarily", () => {
    test("the command sees the temporary content and every byte comes back", async () => {
        put("a.txt", `${BOM}one\r\nold\r\nlast`);
        const result = await runTemporarily({
            cwd: dir,
            edits: [swap("a.txt", "old", "temporary")],
            run: "grep -q temporary a.txt",
        });
        expect(result).toMatchObject({ ok: true, exitCode: 0, expected: "pass", blocked: [] });
        expect(result.restored).toEqual([at("a.txt")]);
        expect(result.unknown).toBeUndefined();
        expect(bytes("a.txt")).toBe(Buffer.from(`${BOM}one\r\nold\r\nlast`).toString("latin1"));
        expect(pending()).toEqual([]);
    });

    test("an empty file, and a path with a space and a non-ASCII name, outside any git repository", async () => {
        put("dir ü/přehled empty.txt", "");
        const result = await runTemporarily({
            cwd: dir,
            edits: [{ file: "dir ü/přehled empty.txt", ops: [{ kind: "append", text: "x" }] }],
            run: "test -s 'dir ü/přehled empty.txt'",
        });
        expect(result.ok).toBe(true);
        expect(bytes("dir ü/přehled empty.txt")).toBe("");
    });

    test("expect fail: a red command is ok, a green one is not", async () => {
        put("a.txt", "old\n");
        const edits = [swap("a.txt", "old", "new")];
        const red = await runTemporarily({ cwd: dir, edits, run: "grep -q old a.txt", expect: "fail" });
        expect(red).toMatchObject({ ok: true, exitCode: 1, expected: "fail" });

        const green = await runTemporarily({ cwd: dir, edits, run: "grep -q new a.txt", expect: "fail" });
        expect(green).toMatchObject({ ok: false, exitCode: 0 });
        expect(bytes("a.txt")).toBe("old\n");
    });

    test("a missing binary is unknown, also when a failure was expected", async () => {
        put("a.txt", "old\n");
        const result = await runTemporarily({
            cwd: dir,
            edits: [swap("a.txt", "old", "new")],
            run: "no-such-binary-fr-test",
            expect: "fail",
        });
        expect(result.ok).toBe(false);
        expect(result.exitCode).toBe(127);
        expect(result.unknown).toContain("127");
        expect(bytes("a.txt")).toBe("old\n");
    });

    test("a timeout is unknown, the files are back, and the whole process group is gone", async () => {
        put("a.txt", "old\n");
        const result = await runTemporarily({
            cwd: dir,
            edits: [swap("a.txt", "old", "new")],
            run: "sh -c 'sleep 2 && touch late'",
            expect: "fail",
            timeoutMs: 300,
        });
        expect(result).toMatchObject({ ok: false, exitCode: null });
        expect(result.unknown).toContain("timed out");
        expect(bytes("a.txt")).toBe("old\n");
        await Bun.sleep(2500);
        expect(fs.existsSync(at("late"))).toBe(false);
    });

    test("a process the command leaves behind cannot write after the files are back", async () => {
        put("a.txt", "old\n");
        const result = await runTemporarily({
            cwd: dir,
            edits: [swap("a.txt", "old", "new")],
            run: "sh -c '(sleep 1 && echo late > a.txt) > /dev/null 2>&1 &'",
        });
        expect(result.ok).toBe(true);
        await Bun.sleep(1500);
        expect(bytes("a.txt")).toBe("old\n");
    });

    test("a created, a deleted and a renamed file all go back", async () => {
        put("gone.txt", "g");
        put("moved.sh", "m\n");
        fs.chmodSync(at("moved.sh"), 0o755);
        const result = await runTemporarily({
            cwd: dir,
            edits: [
                { file: "new/deeper/made.txt", createWith: "made\n" },
                { file: "gone.txt", delete: true },
                { file: "moved.sh", renameTo: "other/moved.sh" },
            ],
            run: "test -f new/deeper/made.txt && test ! -f gone.txt && test -x other/moved.sh && test ! -f moved.sh",
        });
        expect(result.ok).toBe(true);
        expect(fs.existsSync(at("new"))).toBe(false);
        expect(fs.existsSync(at("other"))).toBe(false);
        expect(bytes("gone.txt")).toBe("g");
        expect(fs.statSync(at("moved.sh")).mode & 0o777).toBe(0o755);
    });

    test("a foreign edit during the run stays, and the backup is named", async () => {
        put("a.txt", "old\n");
        const result = await runTemporarily({
            cwd: dir,
            edits: [swap("a.txt", "old", "new")],
            run: "sh -c 'printf foreign > a.txt'",
        });
        expect(result.ok).toBe(false);
        expect(result.restored).toEqual([]);
        expect(result.blocked.map((b) => b.file)).toEqual([at("a.txt")]);
        expect(bytes("a.txt")).toBe("foreign");

        const backup = result.blocked[0].reason.match(/backup: (.+?) \(/)?.[1] ?? "";
        expect(fs.readFileSync(backup, "utf8")).toBe("old\n");

        // The record stays and every later start says it again, also in the process that made it.
        expect(pending()).toHaveLength(1);
        expect(restorePending().blocked.map((b) => b.file)).toEqual([at("a.txt")]);
        expect(bytes("a.txt")).toBe("foreign");

        fs.writeFileSync(at("a.txt"), "old\n");
        expect(restorePending().restored).toEqual([at("a.txt")]);
        expect(pending()).toEqual([]);
    });

    test("an edit that changes nothing is unknown", async () => {
        put("a.txt", "old\n");
        const result = await runTemporarily({
            cwd: dir,
            edits: [{ file: "a.txt", ops: [{ find: "absent", replace: "x", optional: true }] }],
            run: "true",
        });
        expect(result.ok).toBe(false);
        expect(result.unknown).toContain("changed no file");
    });

    test("a pipe is refused and a missed needle throws, with nothing written", async () => {
        put("a.txt", "old\n");
        await expect(
            runTemporarily({ cwd: dir, edits: [swap("a.txt", "old", "new")], run: "cat a.txt | head" })
        ).rejects.toThrow("contains a pipe");
        await expect(
            runTemporarily({ cwd: dir, edits: [swap("a.txt", "absent", "new")], run: "true" })
        ).rejects.toThrow("MISS");
        expect(bytes("a.txt")).toBe("old\n");
        expect(pending()).toEqual([]);
    });

    test("kill -9 in the middle: the old bytes are back after the next start", async () => {
        put("a.txt", "old\n");
        const { child, exited } = await startChild("touch started && sleep 5");
        expect(bytes("a.txt")).toBe("temporary\n");

        // While the owner lives, nothing is restored and a second run on the same file is refused.
        expect(restorePending()).toEqual({ restored: [], blocked: [] });
        await expect(
            runTemporarily({ cwd: dir, edits: [swap("a.txt", "temporary", "x")], run: "true" })
        ).rejects.toThrow("already holds");
        expect(bytes("a.txt")).toBe("temporary\n");

        child.kill("SIGKILL");
        await exited;
        expect(await recovered()).toEqual({ restored: [at("a.txt")], blocked: [] });
        expect(bytes("a.txt")).toBe("old\n");
        expect(pending()).toEqual([]);
    }, 90_000);

    test("kill -9 with a created and a deleted file: both are undone, the new folder too", async () => {
        put("gone.txt", `${BOM}g\r\n`);
        const { child, exited } = await startChild("touch started && sleep 5", [
            { file: "new/made.txt", createWith: "made\n" },
            { file: "gone.txt", delete: true },
        ]);
        child.kill("SIGKILL");
        await exited;
        expect((await recovered()).blocked).toEqual([]);
        expect(fs.existsSync(at("new"))).toBe(false);
        expect(bytes("gone.txt")).toBe(Buffer.from(`${BOM}g\r\n`).toString("latin1"));
    }, 90_000);

    test("a foreign edit after a kill -9 is kept", async () => {
        put("a.txt", "old\n");
        const { child, exited } = await startChild("touch started && sleep 5");
        child.kill("SIGKILL");
        await exited;
        put("a.txt", "mine\n");
        const { blocked } = await recovered();
        expect(blocked.map((b) => b.file)).toEqual([at("a.txt")]);
        expect(blocked[0].reason).toContain("it changed during the run");
        expect(bytes("a.txt")).toBe("mine\n");
    }, 90_000);

    test("a file that a dead run has not given back is refused, because its content is not the original", async () => {
        put("a.txt", "temporary\n");
        put("b.txt", "b\n");
        const folder = path.join(journalHome(), "pending");
        fs.mkdirSync(folder, { recursive: true });
        const record = (name: string, pid: number, files: string[]): void => {
            const entries = files.map((file) => ({
                file: at(file),
                before: "0",
                temporary: "1",
                backup: null,
                mode: null,
            }));
            const content = { v: 1, pid, started: null, finished: false, files: entries, dirs: [] };
            fs.writeFileSync(path.join(folder, name), JSON.stringify(content));
        };
        // The live run holds b.txt, so recovery leaves the whole record of the dead one for later.
        record("dead.json", spawnSync("true", { env: process.env }).pid, ["a.txt", "b.txt"]);
        record("live.json", process.pid, ["b.txt"]);

        await expect(
            runTemporarily({ cwd: dir, edits: [swap("a.txt", "temporary", "x")], run: "true" })
        ).rejects.toThrow("ended before it put");
        expect(bytes("a.txt")).toBe("temporary\n");
        expect(pending().sort()).toEqual(["dead.json", "live.json"]);
    });

    test("recovery stops the command a killed run left behind, so it cannot write after the restore", async () => {
        put("a.txt", "old\n");
        const { child, exited } = await startChild("touch started && sleep 1 && printf late > a.txt");
        await commandRecorded({ child, exited });
        child.kill("SIGKILL");
        await exited;
        expect(await recovered()).toEqual({ restored: [at("a.txt")], blocked: [] });
        await Bun.sleep(1500);
        expect(bytes("a.txt")).toBe("old\n");
    }, 90_000);

    test("a file of the batch that does not change is held while the command runs", async () => {
        put("a.txt", "old\n");
        put("same.txt", "original\n");
        const other = path.join(root, "other.ts");
        fs.writeFileSync(
            other,
            `import { runTemporarily } from ${JSON.stringify(MODULE)};
const edits = [{ file: "same.txt", ops: [{ find: "original", replace: "temporary" }] }];
await runTemporarily({ cwd: ${JSON.stringify(dir)}, run: "true", edits });
`
        );
        const result = await runTemporarily({
            cwd: dir,
            edits: [swap("a.txt", "old", "temporary"), swap("same.txt", "original", "original")],
            run: `"${process.execPath}" "${other}"`,
        });
        expect(result.output.join("\n")).toContain("already holds");
        expect(result.ok).toBe(false);
    }, 90_000);

    test("a killed command that is still listed keeps its files for a later start, with no wait", async () => {
        put("a.txt", "old\n");
        const run = await startChild("touch started && sleep 5");
        await commandRecorded(run);
        run.child.kill("SIGKILL");
        await run.exited;

        // The kill does nothing here, so the command stays listed.
        const kill = spyOn(process, "kill").mockImplementation(() => true);
        const sleep = spyOn(Bun, "sleepSync");
        try {
            const report = restorePending();
            expect(report.restored).toEqual([]);
            expect(report.blocked[0].reason).toContain("a later start puts the file back");
            expect(sleep).toHaveBeenCalledTimes(0);
        } finally {
            kill.mockRestore();
            sleep.mockRestore();
        }

        expect(bytes("a.txt")).toBe("temporary\n");
        expect(await recovered()).toEqual({ restored: [at("a.txt")], blocked: [] });
        expect(bytes("a.txt")).toBe("old\n");
    }, 90_000);

    test("a command that cannot be recorded is stopped before the files go back", async () => {
        put("a.txt", "old\n");
        const rename = fs.renameSync;
        const failing = spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (String(from).endsWith(".json.tmp") && fs.readFileSync(from, "utf8").includes('"command"')) {
                throw new Error("disk full");
            }

            rename(from, to);
        });
        try {
            const result = await runTemporarily({
                cwd: dir,
                edits: [swap("a.txt", "old", "temporary")],
                run: "sleep 1 && printf late > a.txt",
            });
            expect(result).toMatchObject({ ok: false, exitCode: null, blocked: [] });
            expect(result.unknown).toContain("disk full");
        } finally {
            failing.mockRestore();
        }

        await Bun.sleep(1500);
        expect(bytes("a.txt")).toBe("old\n");
    });

    test("a held file is refused before it is read, so no edit is planned on another run's content", async () => {
        put("a.txt", "old\n");
        const { child, exited } = await startChild("touch started && sleep 5");
        // The needle is only in the original: read first, this run would answer MISS from the other run's bytes.
        await expect(runTemporarily({ cwd: dir, edits: [swap("a.txt", "old", "x")], run: "true" })).rejects.toThrow(
            "already holds"
        );
        child.kill("SIGTERM");
        await exited;
        expect(pending()).toEqual([]);
    }, 90_000);

    test("a rename of a symlink, onto one, or a write through a dangling one is refused", async () => {
        put("target.txt", "old\n");
        fs.symlinkSync(at("target.txt"), at("link.txt"));
        fs.symlinkSync(at("nowhere.txt"), at("dangling.txt"));
        const attempts = [
            [{ file: "link.txt", renameTo: "other.txt" }],
            [{ file: "target.txt", renameTo: "dangling.txt" }],
            [{ file: "dangling.txt", createWith: "x\n" }],
        ];
        for (const edits of attempts) {
            await expect(runTemporarily({ cwd: dir, edits, run: "true" })).rejects.toThrow();
        }

        expect(fs.lstatSync(at("link.txt")).isSymbolicLink()).toBe(true);
        expect(fs.lstatSync(at("dangling.txt")).isSymbolicLink()).toBe(true);
        expect(bytes("target.txt")).toBe("old\n");
        expect(pending()).toEqual([]);
    });

    test("SIGTERM restores before the process ends", async () => {
        put("a.txt", "old\n");
        const { child, exited } = await startChild("touch started && sleep 5");
        child.kill("SIGTERM");
        expect(await exited).toBe("SIGTERM");
        expect(bytes("a.txt")).toBe("old\n");
        expect(pending()).toEqual([]);
    }, 90_000);

    test("a next run restores a dead record first, and a reused pid counts as dead", async () => {
        put("a.txt", "old\n");
        const { child, exited } = await startChild("touch started && sleep 5");
        child.kill("SIGKILL");
        await exited;
        const record = path.join(journalHome(), "pending", pending()[0]);
        const stale = JSON.parse(fs.readFileSync(record, "utf8"));
        fs.writeFileSync(record, JSON.stringify({ ...stale, pid: process.pid }));

        const result = await runTemporarily({ cwd: dir, edits: [swap("a.txt", "old", "new")], run: "true" });
        expect(result.ok).toBe(true);
        expect(bytes("a.txt")).toBe("old\n");
        expect(pending()).toEqual([]);
    }, 90_000);

    test("an unreadable record is reported, never thrown", () => {
        expect(restorePending()).toEqual({ restored: [], blocked: [] });
        fs.mkdirSync(path.join(journalHome(), "pending"), { recursive: true });
        fs.writeFileSync(path.join(journalHome(), "pending", "broken.json"), "{ half");
        expect(restorePending().blocked[0].reason).toContain("unreadable");
    });
});

const SOURCE = "export const sum = (a: number, b: number): number => a - b;\n";
const FIXED = "export const sum = (a: number, b: number): number => a + b;\n";
const testFile = (body: string): string => `import { expect, test } from "bun:test";
import { sum } from "./sum";

test("sum adds", () => {
    ${body}
});
`;
const ADDS = testFile("expect(sum(2, 3)).toBe(5);");
const BUN_TEST = "bun test ./sum.test.ts";

describe("prove", () => {
    const fixture = (source = SOURCE): void => {
        repo();
        put("sum.ts", source);
        commitAll();
        put("sum.test.ts", ADDS);
    };

    test("fails without the change and passes with it", async () => {
        fixture();
        put("sum.ts", FIXED);
        const result = await prove({ cwd: dir, test: BUN_TEST, without: ["sum.ts"] });
        expect(result).toMatchObject({ proven: true, without: { exitCode: 1 }, with: { exitCode: 0 } });
        expect(result.reason).toContain("against HEAD");
        expect(result.without.failure.join("\n")).toContain("Expected: 5");
        expect(bytes("sum.ts")).toBe(FIXED);
    });

    test("a file of `without` that did not change is held during the first run too", async () => {
        fixture();
        put("settings.txt", "original\n");
        commitAll("settings");
        put("sum.ts", FIXED);
        // The test command tries to take the unchanged file, in both runs.
        const other = path.join(root, "other.ts");
        fs.writeFileSync(
            other,
            `import { appendFileSync } from "node:fs";
import { runTemporarily } from ${JSON.stringify(MODULE)};
const edits = [{ file: "settings.txt", ops: [{ find: "original", replace: "temporary" }] }];
const answer = await runTemporarily({ cwd: ${JSON.stringify(dir)}, run: "true", edits }).then(
    () => "taken",
    (err) => String(err)
);
appendFileSync(${JSON.stringify(path.join(root, "answers.txt"))}, answer.replaceAll("\\n", " ") + "\\n");
`
        );
        const result = await prove({
            cwd: dir,
            test: `"${process.execPath}" "${other}" && ${BUN_TEST}`,
            without: ["sum.ts", "settings.txt"],
        });
        const answers = fs.readFileSync(path.join(root, "answers.txt"), "utf8").trim().split("\n");
        expect(answers).toEqual([expect.stringContaining("already holds"), expect.stringContaining("already holds")]);
        expect(result.proven).toBe(true);
    }, 90_000);

    test("a test that passes on the old source cannot fail", async () => {
        fixture();
        put("sum.ts", FIXED);
        put("sum.test.ts", testFile('expect(typeof sum).toBe("function");'));
        const result = await prove({ cwd: dir, test: BUN_TEST, without: ["sum.ts"] });
        expect(result.proven).toBe(false);
        expect(result.reason).toContain("cannot fail");
        expect(bytes("sum.ts")).toBe(FIXED);
    });

    test("a committed change is compared with HEAD~1, and the answer says so", async () => {
        fixture();
        put("sum.ts", FIXED);
        commitAll("fix");
        const result = await prove({ cwd: dir, test: BUN_TEST, without: ["sum.ts"] });
        expect(result.proven).toBe(true);
        expect(result.reason).toContain("HEAD~1");
    });

    test("one commit and no change: nothing to take away", async () => {
        repo();
        put("sum.ts", FIXED);
        put("sum.test.ts", ADDS);
        commitAll();
        const result = await prove({ cwd: dir, test: BUN_TEST, without: ["sum.ts"] });
        expect(result.proven).toBe(false);
        expect(result.without.exitCode).toBeNull();
        expect(result.reason).toContain("HEAD~1");
    });

    test("a new module that is gone without the change does not resolve: not a proof", async () => {
        repo();
        put("readme.txt", "x");
        commitAll();
        put("sum.ts", FIXED);
        put("sum.test.ts", ADDS);
        const result = await prove({ cwd: dir, test: BUN_TEST, without: ["sum.ts"] });
        expect(result.proven).toBe(false);
        expect(result.reason).toContain("does not resolve");
        expect(bytes("sum.ts")).toBe(FIXED);
    });

    test("old source that does not parse, or lacks the export, is not a proof", async () => {
        fixture("export const sum = (\n");
        put("sum.ts", FIXED);
        const broken = await prove({ cwd: dir, test: BUN_TEST, without: ["sum.ts"] });
        expect(broken.proven).toBe(false);
        expect(broken.reason).toContain("parse");

        put("sum.ts", "export const other = 1;\n");
        commitAll("other");
        put("sum.ts", FIXED);
        const missing = await prove({ cwd: dir, test: BUN_TEST, without: ["sum.ts"] });
        expect(missing.proven).toBe(false);
        expect(missing.reason).toContain("export");
    });

    test("no test found, a missing binary, and a command that is red with the change", async () => {
        fixture();
        put("sum.ts", FIXED);
        const none = await prove({ cwd: dir, test: "bun test ./absent.test.ts", without: ["sum.ts"] });
        expect(none.proven).toBe(false);
        expect(none.reason).toContain("no test");

        const binary = await prove({ cwd: dir, test: "no-such-binary-fr-test", without: ["sum.ts"] });
        expect(binary.proven).toBe(false);
        expect(binary.without.exitCode).toBe(127);
        expect(binary.reason).toContain("unknown");

        const red = await prove({ cwd: dir, test: "false", without: ["sum.ts"] });
        expect(red.proven).toBe(false);
        expect(red.with.exitCode).toBe(1);
        expect(red.reason).toContain("with the change");
    });

    test("no git repository, a revision that does not exist, and a file that exists nowhere", async () => {
        put("sum.ts", FIXED);
        const plain = await prove({ cwd: dir, test: "true", without: ["sum.ts"] });
        expect(plain.proven).toBe(false);
        expect(plain.reason).toContain("git repository");

        repo();
        commitAll();
        const revision = await prove({ cwd: dir, test: "true", without: ["sum.ts"], against: "nowhere" });
        expect(revision.reason).toContain("nowhere");
        const absent = await prove({ cwd: dir, test: "true", without: ["absent.ts"] });
        expect(absent.proven).toBe(false);
        expect(absent.reason).toContain("absent.ts");
        const same = await prove({ cwd: dir, test: "true", without: ["sum.ts"], against: "HEAD" });
        expect(same.reason).toContain("nothing to take away");
        await expect(prove({ cwd: dir, test: "true; true", without: ["sum.ts"] })).rejects.toThrow("chain");
    });

    test("a summary that a test printed itself does not say that no test ran", async () => {
        fixture();
        put("sum.ts", FIXED);
        const nested = 'console.log(" 0 pass\\n 1 fail\\nRan 0 tests across 1 file. [1.00ms]");';
        put("sum.test.ts", testFile(`${nested}\n    expect(sum(2, 3)).toBe(5);`));
        const result = await prove({ cwd: dir, test: BUN_TEST, without: ["sum.ts"] });

        expect(result.reason).toContain("passes with it");
        expect(result.proven).toBe(true);
    });

    test("a green run in which every test was skipped is not a proof", async () => {
        fixture();
        put("sum.ts", FIXED);
        put(
            "sum.test.ts",
            `import { expect, test } from "bun:test";
import { sum } from "./sum";

test.skipIf(sum(1, 1) === 2)("sum adds", () => {
    expect(sum(2, 3)).toBe(5);
});
`
        );
        const result = await prove({ cwd: dir, test: BUN_TEST, without: ["sum.ts"] });
        expect(result.proven).toBe(false);
        expect(result.reason).toContain("no test ran with the change");
    });

    test("a removed executable script is executable again for the run", async () => {
        repo();
        put("check.sh", "#!/bin/sh\nexit 3\n");
        fs.chmodSync(at("check.sh"), 0o755);
        commitAll();
        fs.rmSync(at("check.sh"));
        // The shell reads the file, so macOS never checks an executable that is gone a moment later. The mode is
        // checked on its own: without it the command ends with 1, not with the script's 3.
        const result = await prove({ cwd: dir, test: "test -x check.sh && sh check.sh", without: ["check.sh"] });
        expect(result.without.exitCode).toBe(3);
        expect(result.proven).toBe(false);
        expect(fs.existsSync(at("check.sh"))).toBe(false);
    });

    test("a symlink is refused, and its target stays", async () => {
        fixture();
        put("sum.ts", FIXED);
        fs.symlinkSync(at("sum.ts"), at("link.ts"));
        const proof = await prove({ cwd: dir, test: "true", without: ["link.ts"] });
        expect(proof.reason).toContain("not a plain file");
        await expect(
            runTemporarily({ cwd: dir, edits: [{ file: "link.ts", delete: true }], run: "true" })
        ).rejects.toThrow("symlink");
        expect(bytes("sum.ts")).toBe(FIXED);
    });

    test("CRLF, BOM, no final newline, a space and a non-ASCII name go back byte for byte", async () => {
        repo();
        put("dir ü/přehled.txt", `${BOM}old\r\nend`);
        commitAll();
        put("dir ü/přehled.txt", `${BOM}new\r\nend`);
        const result = await prove({ cwd: at("dir ü"), test: "grep -q new přehled.txt", without: ["přehled.txt"] });
        expect(result.proven).toBe(true);
        expect(bytes("dir ü/přehled.txt")).toBe(Buffer.from(`${BOM}new\r\nend`).toString("latin1"));
    });
});
