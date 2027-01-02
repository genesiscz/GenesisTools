import { beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const CHECK = join(import.meta.dir, "assistant-private-check.sh");
const ENGINE = "src/macos/GenesisKit/Sources/GenesisKitAIEngine/Turn.swift";
const PERF = "src/macos/GenesisKit/Sources/GenesisKitBase/Perf/HangWatch.swift";
const TESTS = "src/macos/GenesisKit/Tests/GenesisKitAIEngineTests/TurnTests.swift";

/** Every needle here is invented, as in placeholder-check.test.ts: the real list never enters the repository. */
const LIST = ["# a comment", "", "a person\t\\bWile E\\. Coyote\\b", "a customer\troadrunner-industries"].join("\n");

function spawn(command: string[], cwd: string, env: Record<string, string | undefined> = {}) {
    const proc = Bun.spawnSync(command, { cwd, env: { ...process.env, ...env }, timeout: 30_000 });
    return { code: proc.exitCode, output: proc.stdout.toString() + proc.stderr.toString() };
}

/** A gitleaks that finds nothing: a CI runner has none, and its own search is not what is tested here. */
const BIN = mkdtempSync(join(tmpdir(), "assistant-check-bin-"));
writeFileSync(join(BIN, "gitleaks"), "#!/bin/sh\nexit 0\n");
chmodSync(join(BIN, "gitleaks"), 0o755);

interface Step {
    files: Record<string, string | Uint8Array>;
    message?: string;
}

/** A repository with one public commit, and one commit for each step on top of it. */
function check(steps: Step[], { list = LIST, env = {} }: { list?: string | null; env?: Record<string, string> } = {}) {
    const root = mkdtempSync(join(tmpdir(), "assistant-check-"));
    const git = (...args: string[]) => {
        const { code, output } = spawn(
            [
                "git",
                "-c",
                "user.name=alice",
                "-c",
                "user.email=alice@example.com",
                "-c",
                "core.hooksPath=/dev/null",
                ...args,
            ],
            root
        );

        if (code !== 0) {
            throw new Error(`git ${args.join(" ")} exited ${code}: ${output}`);
        }

        return output.trim();
    };
    const commit = ({ files, message = "a step" }: Step) => {
        for (const [name, text] of Object.entries(files)) {
            mkdirSync(dirname(join(root, name)), { recursive: true });
            writeFileSync(join(root, name), text);
        }

        git("add", "-A");
        git("commit", "-q", "-m", message);
    };

    git("init", "-q");
    commit({ files: { "notes.md": "roadrunner-industries was public before\n", [PERF]: "let old = 1\n" } });
    const base = git("rev-parse", "HEAD");

    for (const step of steps) {
        commit(step);
    }

    const file = join(root, ".git", "list.txt");

    if (list !== null) {
        writeFileSync(file, `${list}\n`);
    }

    return spawn(["bash", CHECK, base, "HEAD", root], root, {
        ASSISTANT_MARKERS_FILE: file,
        PATH: `${BIN}:${process.env.PATH}`,
        ...env,
    });
}

describe("assistant private check", () => {
    let removedLater: ReturnType<typeof check>;

    beforeAll(() => {
        removedLater = check([
            { files: { [ENGINE]: "// Wile E. Coyote asked for this\nlet turn = 1\n" } },
            { files: { [ENGINE]: "let turn = 1\n" } },
        ]);
    });

    test("finds a name that a later commit took out, because its commit leaves too", () => {
        expect(removedLater.code).toBe(1);
        expect(removedLater.output).toContain(`${ENGINE}:1`);
    });

    test("never prints the text that it found", () => {
        expect(removedLater.output).not.toContain("Coyote");
    });

    test("reads the tests and the messages too, in any case of the letters", () => {
        const { code, output } = check([
            { files: { [TESTS]: 'let host = "ROADRUNNER-industries"\n' }, message: "what wile e. coyote wanted" },
        ]);

        expect(code).toBe(1);
        expect(output).toContain(`${TESTS}:1`);
        expect(output).toContain("in its message");
    });

    test("reads what such a commit adds to other files, and not what stood there before", () => {
        const clean = check([
            { files: { [ENGINE]: "let turn = 1\n", "notes.md": "roadrunner-industries was public before\nmore\n" } },
        ]);
        const added = check([
            { files: { [ENGINE]: "let turn = 1\n", "docs/list.md": "one\nroadrunner-industries\n" } },
        ]);

        expect(clean.output).toContain("2 pattern(s) over 1 commit(s)");
        expect(clean.code).toBe(0);
        expect(added.code).toBe(1);
        expect(added.output).toContain("docs/list.md:2");
    });

    test("reads the files that the private app shares with the base, and each copied file wherever it lies", () => {
        const shared = check([{ files: { [PERF]: "let old = 1 // Wile E. Coyote\n" } }]);
        const copied = check([
            { files: { "src/other/Copy.swift": "// Copied from Rewinder/a/Copy.swift\n// Wile E. Coyote\n" } },
        ]);

        expect(shared.code).toBe(1);
        expect(shared.output).toContain(`${PERF}:1`);
        expect(copied.code).toBe(1);
        expect(copied.output).toContain("src/other/Copy.swift:2");
    });

    test("finds a word in the name of a file without printing it, and names each picture", () => {
        const name = ENGINE.replace("Turn", "roadrunner-industries");
        const { code, output } = check([
            { files: { [name]: "let turn = 1\n", "docs/shot.png": new Uint8Array([137, 80, 78, 71, 0, 1, 2]) } },
        ]);

        expect(code).toBe(1);
        expect(output).toContain("the name of a file");
        expect(output).not.toContain("roadrunner");
        expect(output).toMatch(/look at it yourself: [0-9a-f]{12} docs\/shot\.png/);
    });

    test("without the list or without gitleaks the assistant does not leave, and nothing turns that off", () => {
        const files = { [ENGINE]: "let turn = 1\n" };
        const noGitleaks = { PATH: "/usr/bin:/bin" };

        expect(check([{ files }], { list: null })).toMatchObject({
            code: 1,
            output: expect.stringContaining("is not there"),
        });
        expect(check([{ files }], { list: null, env: { ASSISTANT_PRIVATE_CHECK: "off" } }).code).toBe(1);
        expect(check([{ files }], { env: noGitleaks })).toMatchObject({
            code: 1,
            output: expect.stringContaining("gitleaks is not installed"),
        });
    });

    test("a known line passes only in its file, at its line and with its text", () => {
        const file = "src/macos/GenesisKit/Sources/GenesisKitAIEngine/Providers/PlanProvider.swift";
        const script = readFileSync(join(import.meta.dir, "assistant-private-check.sh"), "utf8");
        const at = Number(/PlanProvider\.swift:(\d+):/.exec(script)?.[1]);
        const lines = readFileSync(join(import.meta.dir, "../..", file), "utf8")
            .split("\n")
            .slice(0, at);
        const known = lines[at - 1];
        const list = `a product\t${known.trim().replace(/[^\w\s]/g, "\\$&")}`;
        const run = (name: string, text: string[]) => check([{ files: { [name]: text.join("\n") } }], { list });
        const passed = run(file, lines);

        expect(passed.output).toContain(`${file}:${at}`);
        expect(passed.output).not.toContain(known.trim());
        expect(passed.code).toBe(0);
        expect(run(file, ["", ...lines]).code).toBe(1);
        expect(run(file, [...lines.slice(0, at - 1), `${known} // more`]).code).toBe(1);
        expect(run(file, [...lines, known]).code).toBe(1);
        expect(run(ENGINE, lines).code).toBe(1);
    });

    test("a machine without the list may push what is not the assistant", () => {
        expect(check([{ files: { "other.md": "x\n" } }], { list: null }).code).toBe(0);
        expect(check([{ files: { [PERF]: "let old = 2\n" } }], { list: null })).toMatchObject({
            code: 0,
            output: expect.stringContaining("not checked"),
        });
    });

    test("an unknown base is no pass", () => {
        const { code, output } = spawn(["bash", CHECK, "0123456789abcdef0123456789abcdef01234567"], import.meta.dir);

        expect(code).toBe(2);
        expect(output).toContain("nothing was checked");
    });

    test("a list without a pattern, or with one that does not compile, is no pass", () => {
        const files = { [ENGINE]: "let turn = 1\n" };

        expect(check([{ files }], { list: "# nothing yet" }).code).toBeGreaterThan(1);
        expect(check([{ files }], { list: "broken\t(unclosed" }).code).toBeGreaterThan(1);
    });
});
