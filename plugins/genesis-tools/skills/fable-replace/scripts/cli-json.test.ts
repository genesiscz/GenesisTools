import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ReconReport, RunReportJson } from "./types";

// The CLI's JSON doors through the real CLI: --edits - with --json answers one JSON object on stdout (and nothing else
// on either stream), a MISS is ok false with its reason, --quiet alone gives the stat level, --find answers a ReconReport,
// and --rename-module - renames a symbol, its file and every import in a git fixture as one staged git rename, which
// --rollback undoes. The gitMove cases live here and not in runner-output.test.ts, so git runs in the CLI child and
// never through spawnSync in this test worker (oven-sh/bun#34069). Six bun spawns and one git fixture repo; every
// child is awaited.

const CLI = path.join(import.meta.dir, "cli.ts");
const SESSION_KEYS = [
    "CLAUDE_CODE_SESSION_ID",
    "CODEX_THREAD_ID",
    "GROK_SESSION_ID",
    "FABLE_REPLACE_SESSION",
    "FABLE_REPLACE_HARNESS",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
];
const USE_TS = 'import { Foo } from "./Foo";\n\nexport const made = new Foo();\n';

interface Child {
    status: number;
    stdout: string;
    stderr: string;
}

let base = "";
let env: NodeJS.ProcessEnv = {};

const put = (rel: string, content: string): void => {
    const full = path.join(base, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
};

const read = (rel: string): string => fs.readFileSync(path.join(base, rel), "utf8");

const spawn = async (argv: string[], { cwd, stdin }: { cwd: string; stdin?: string }): Promise<Child> => {
    const proc = Bun.spawn(argv, {
        cwd,
        stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
    });
    const [stdout, stderr, status] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);
    return { status, stdout, stderr };
};

const cli = (args: string[], options: { cwd: string; stdin?: string }): Promise<Child> =>
    spawn([process.execPath, CLI, ...args], options);

/** The run report of a --json call: stdout must be exactly one JSON object, or the parse throws. */
const reportOf = (child: Child): RunReportJson => JSON.parse(child.stdout);

/** The CLI's backup folders (cli-*) under `dir` that hold nothing. */
const emptyBackupDirs = (dir: string): string[] => {
    if (!fs.existsSync(dir)) {
        return [];
    }

    return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .flatMap((entry) => {
            const full = path.join(dir, entry.name);
            return entry.name.startsWith("cli-") && fs.readdirSync(full).length === 0 ? [full] : emptyBackupDirs(full);
        });
};

beforeAll(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "cli-json-"));
    env = {
        ...process.env,
        NO_COLOR: "1",
        FABLE_REPLACE_HOME: path.join(base, "home"),
        FABLE_REPLACE_SCRATCH_ROOT: path.join(base, "scratch"),
    };
    for (const key of SESSION_KEYS) {
        delete env[key];
    }
});

afterAll(() => {
    fs.rmSync(base, { recursive: true, force: true });
});

describe("the CLI takes what the MCP tool takes", () => {
    test("the whole input of a call: its edits, its cwd and its options, and a flag of the command line wins", async () => {
        put("call/a.ts", "const a = 1;\n");
        const dir = path.join(base, "call");
        const call = {
            cwd: dir,
            edits: [{ path: "a.ts", old_string: "1", new_string: "2" }],
            dryRun: true,
            diff: "full",
        };
        const dry = await cli(["--edits", "-", "--json"], { cwd: base, stdin: JSON.stringify(call) });
        expect([dry.status, reportOf(dry).dryRun]).toEqual([0, true]);
        expect(reportOf(dry).files[0].diff).toContain("+ const a = 2;");
        const flat = { cwd: dir, file: "a.ts", find: "1", replace: "2", diff: "full" };
        const landed = await cli(["--edits", "-", "--json", "--diff", "none"], {
            cwd: base,
            stdin: JSON.stringify(flat),
        });
        expect(reportOf(landed).files[0].diff).toBeUndefined();
        expect(fs.readFileSync(path.join(dir, "a.ts"), "utf8")).toBe("const a = 2;\n");
    });

    test("--dry-run is --dry, and --fix repairs a refused batch and saves it as a new file", async () => {
        put("fix/a.ts", "const a = 1;\nconst b = 1;\n");
        const dir = path.join(base, "fix");
        const edits = [
            { file: "a.ts", find: "a = 1", replace: "a = 2" },
            { file: "a.ts", find: "b = 7", replace: "b = 8" },
        ];
        const dry = await cli(["--edits", "-", "--json", "--dry-run", "--cwd", dir], {
            cwd: base,
            stdin: JSON.stringify(edits),
        });
        expect(reportOf(dry)).toMatchObject({ dryRun: true, ok: false });
        // Behind --find the same text is a pattern, not the flag.
        const found = await cli(["--find", "--dry-run", "--json", "--cwd", dir], { cwd: base });
        expect(found.stdout).toContain('"--dry-run"');
        const miss = reportOf(
            await cli(["--edits", "-", "--json", "--cwd", dir], { cwd: base, stdin: JSON.stringify(edits) })
        );
        const saved = miss.retry?.file ?? "";
        const again = async (fix: object) =>
            reportOf(
                await cli(["--edits", saved, "--fix", "-", "--json", "--cwd", dir], {
                    cwd: base,
                    stdin: JSON.stringify(fix),
                })
            );
        const second = await again({ "[1]": { find: "b = 6" } });
        expect(second.ok).toBe(false);
        expect(second.retry?.file).not.toBe(saved);
        expect(JSON.parse(fs.readFileSync(second.retry?.file ?? "", "utf8"))[1].find).toBe("b = 6");
        expect((await again({ "[1]": { find: "b = 1" } })).ok).toBe(true);
        expect(fs.readFileSync(path.join(dir, "a.ts"), "utf8")).toBe("const a = 2;\nconst b = 8;\n");
    });

    test("an option of another type is refused, filePath is the file, and a named lookup is printed", async () => {
        put("typed/a.ts", "export function f() {\n    return 1;\n}\n");
        const dir = path.join(base, "typed");
        const send = async (call: object) =>
            cli(["--edits", "-", "--json", "--cwd", dir], { cwd: base, stdin: JSON.stringify(call) });
        const typed = await send({ dryRun: "true", edits: [{ file: "a.ts", find: "1", replace: "2" }] });
        expect(typed.status).toBe(2);
        expect(reportOf(typed).error).toContain("dryRun must be true or false");
        expect(fs.readFileSync(path.join(dir, "a.ts"), "utf8")).toContain("return 1;");
        expect((await send({ filePath: "a.ts", edits: [{ find: "1", replace: "3" }] })).status).toBe(0);
        const found = await cli(["--find-json", "-", "--cwd", dir], {
            cwd: base,
            stdin: JSON.stringify({ file: "a.ts", symbol: "f", part: "body" }),
        });
        expect(found.stdout).toContain("return 3;");
        expect(found.stdout).toContain('was: "');
    });

    test("a lockfile is refused, and a file outside of the folder is a warning", async () => {
        put("lock/bun.lock", "{}\n");
        put("beside.ts", "const a = 1;\n");
        const dir = path.join(base, "lock");
        const send = async (file: string) =>
            reportOf(
                await cli(["--edits", "-", "--json", "--cwd", dir], {
                    cwd: base,
                    stdin: JSON.stringify([{ file, append: "// x" }]),
                })
            );
        expect((await send("bun.lock")).files[0].reason).toContain("a lockfile");
        const outside = await send("../beside.ts");
        expect([outside.ok, outside.warnings?.[0]]).toEqual([true, `../beside.ts: outside of cwd (${dir})`]);
    });
});
describe("--edits - --json", () => {
    test("a find cannot invoke housekeeping and a JSON find preserves slash literals and comma roots", async () => {
        put("find,a/a.ts", "const a = '/utils/(old)';\n");
        const input = { pattern: "/utils/(old)", roots: ["find,a"] };
        const found = await cli(["--find-json", "-", "--json", "--cwd", base], {
            cwd: base,
            stdin: JSON.stringify(input),
        });
        expect(found.status).toBe(0);
        expect(JSON.parse(found.stdout)).toMatchObject({ pattern: "/utils/(old)", total: 1 });
        const refused = await cli(["--find", "a", "--prune"], { cwd: base });
        expect(refused.status).toBe(2);
        expect(refused.stderr).toContain("Nothing was done");
        const literal = await cli(["--find", "--json", "--cwd", path.join(base, "find,a")], { cwd: base });
        expect(literal.status).toBe(0);
        expect(literal.stdout).toContain("--json:");
    });

    test("a dry literal edit answers one JSON object with ok true, and a report over 64 KB parses whole", async () => {
        put("edits/a.ts", "const x = 1;\n");
        put("edits/big.ts", `export const big = "${"a".repeat(70_000)}";\n`);
        const edits = [
            { file: "a.ts", ops: [{ find: "x", replace: "y" }] },
            { file: "big.ts", ops: [{ find: "const big", replace: "const large" }] },
        ];
        const child = await cli(["--edits", "-", "--json", "--dry", "--cwd", path.join(base, "edits")], {
            cwd: base,
            stdin: JSON.stringify(edits),
        });

        expect(child.status).toBe(0);
        expect(child.stdout.length).toBeGreaterThan(64 * 1024);
        const report = reportOf(child);
        expect(report).toMatchObject({ v: 1, ok: true, exitCode: 0, dryRun: true, missCount: 0, written: [] });
        expect(report.files[0].ops[0].status).toBe("OK");
        expect(report.files[1].diff?.length).toBeGreaterThan(140_000);
        expect(child.stderr).toBe("");
        expect(read("edits/a.ts")).toBe("const x = 1;\n");
    });

    test("an absent needle is ok false with exit 1 and its reason; --quiet alone gives each file a stat and no diff", async () => {
        put("edits/a.ts", "const x = 1;\n");
        put("edits/b.ts", "const b = 1;\n");
        const edits = [
            { file: "a.ts", ops: [{ find: "absent-needle", replace: "y" }] },
            { file: "b.ts", ops: [{ find: "b = 1", replace: "b = 2" }] },
        ];
        const child = await cli(["--edits", "-", "--json", "--dry", "--quiet", "--cwd", path.join(base, "edits")], {
            cwd: base,
            stdin: JSON.stringify(edits),
        });

        expect(child.status).toBe(1);
        const report = reportOf(child);
        expect(report).toMatchObject({ ok: false, exitCode: 1, missCount: 1 });
        const [missed, kept] = report.files;
        expect(missed.ops[0].status).toBe("MISS");
        expect(missed.ops[0].reason).toContain("needle not found");
        expect(kept.diffStat).toEqual({ added: 1, removed: 1 });
        expect(kept.diff).toBeUndefined();
        expect(child.stderr).toBe("");
    });

    test("a run that wrote nothing saves its stdin input 1:1 as retry.file, and the fixed file runs with --edits <file>", async () => {
        put("retry/r.ts", "const r = 1;\n");
        const input = JSON.stringify([{ file: "r.ts", ops: [{ find: "r = 9", replace: "r = 2" }] }]);
        const dir = path.join(base, "retry");
        const missed = await cli(["--edits", "-", "--json", "--cwd", dir], { cwd: base, stdin: input });

        expect(missed.status).toBe(1);
        const retry = reportOf(missed).retry;
        expect(retry?.door).toBe("edits");
        expect(fs.readFileSync(retry?.file ?? "", "utf8")).toBe(input);
        expect(retry?.next).toContain(`--edits ${retry?.file}`);
        expect(missed.stderr).toBe("");

        fs.writeFileSync(retry?.file ?? "", input.replace("r = 9", "r = 1"));
        const fixed = await cli(["--edits", retry?.file ?? "", "--json", "--cwd", dir], { cwd: base });
        expect(fixed.status).toBe(0);
        expect(reportOf(fixed).retry).toBeUndefined();
        expect(read("retry/r.ts")).toBe("const r = 2;\n");
    });

    test("an op whose find equals its replace stops nothing beside a real op, and is a MISS when it is all there is", async () => {
        put("edits/a.ts", "const x = 1;\n");
        put("edits/c.ts", "const c = 1;\n");
        const edits = [
            { file: "c.ts", ops: [{ find: "c = 1", replace: "c = 1" }] },
            { file: "a.ts", ops: [{ find: "const x = 1;", replace: "const x = 2;" }] },
        ];
        const child = await cli(["--edits", "-", "--json", "--cwd", path.join(base, "edits")], {
            cwd: base,
            stdin: JSON.stringify(edits),
        });

        expect(child.status).toBe(0);
        const report = reportOf(child);
        expect(report).toMatchObject({ ok: true, missCount: 0, written: ["a.ts"] });
        expect(report.files[0].ops[0]).toMatchObject({ status: "SKIP", reason: "find === replace (no-op edit)" });
        expect(report.warnings?.join()).toContain("changed nothing");
        expect(read("edits/a.ts")).toBe("const x = 2;\n");

        const alone = await cli(["--edits", "-", "--json", "--cwd", path.join(base, "edits")], {
            cwd: base,
            stdin: JSON.stringify(edits.slice(0, 1)),
        });
        expect(alone.status).toBe(1);
        expect(reportOf(alone).files[0].ops[0]).toMatchObject({ status: "MISS", found: 1 });
    });

    test("an input that cannot be saved for the next call is a warning in the report", async () => {
        put("blocked/scratch", "a file where the scratch root should be a folder");
        const root = env.FABLE_REPLACE_SCRATCH_ROOT;
        env.FABLE_REPLACE_SCRATCH_ROOT = path.join(base, "blocked", "scratch");

        try {
            const child = await cli(["--edits", "-", "--json", "--cwd", base], { cwd: base, stdin: "not json" });

            expect(reportOf(child).warnings?.join("\n")).toContain("could not save the input for the next call");
        } finally {
            env.FABLE_REPLACE_SCRATCH_ROOT = root;
        }
    });

    test("--diff -h asks for help, not for a diff level named -h", async () => {
        const child = await cli(["--diff", "-h"], { cwd: base });

        expect(child.status).toBe(0);
        expect(child.stdout).toContain("--prune");
    });

    test("a refusal (input that is not JSON) is a report with exit 2, and nothing else is printed", async () => {
        const child = await cli(["--edits", "-", "--json", "--cwd", path.join(base, "edits")], {
            cwd: base,
            stdin: "{not json",
        });

        expect(child.status).toBe(2);
        expect(child.stderr).toBe("");
        const report = reportOf(child);
        expect(report).toMatchObject({ ok: false, exitCode: 2 });
        expect(report.error).toContain("the input is not JSON");
    });

    test("every op carries expected and lines as data, on a count mismatch MISS and on an OK alike", async () => {
        put("edits/count.ts", "const Bar = 1; Bar;\nconst x = 2;\n\nBar();\n");
        const edits = [
            {
                file: "count.ts",
                ops: [
                    { find: "Bar", replace: "Baz" },
                    { find: "const x = 2", replace: "const x = 3" },
                ],
            },
        ];
        const child = await cli(["--edits", "-", "--json", "--dry", "--cwd", path.join(base, "edits")], {
            cwd: base,
            stdin: JSON.stringify(edits),
        });

        expect(child.status).toBe(1);
        const [missed, kept] = reportOf(child).files[0].ops;
        expect(missed).toMatchObject({ status: "MISS", found: 3, expected: 1, lines: [1, 1, 4] });
        expect(missed.reason).toContain("expected exactly 1 occurrence(s), found 3 at line(s) 1, 1, 4");
        expect(kept).toMatchObject({ status: "OK", found: 1, expected: 1, lines: [2] });
    });

    test("a real run that writes nothing reports no backupDir and leaves no empty backup folder; a refused file is data", async () => {
        put("edits/whole.ts", "export const whole = 1;\n");
        const refusedRun = await cli(["--edits", "-", "--json", "--cwd", path.join(base, "edits")], {
            cwd: base,
            stdin: JSON.stringify([
                { file: "whole.ts", ops: [{ kind: "rewrite", content: "export const whole = 2;\n" }] },
            ]),
        });
        const missRun = await cli(["--edits", "-", "--json", "--cwd", path.join(base, "edits")], {
            cwd: base,
            stdin: JSON.stringify([{ file: "whole.ts", ops: [{ find: "absent-needle", replace: "y" }] }]),
        });

        expect(refusedRun.status).toBe(2);
        const refused = reportOf(refusedRun);
        expect(refused).toMatchObject({ ok: false, exitCode: 2, written: [] });
        expect(refused.files).toEqual([
            {
                file: "whole.ts",
                action: "refused",
                reason: expect.stringContaining("a rewrite needs expectSha256 on a real run"),
                ops: [],
                postConditionFailures: [],
            },
        ]);
        expect(missRun.status).toBe(1);
        const miss = reportOf(missRun);
        expect(miss).toMatchObject({ ok: false, exitCode: 1, written: [] });
        expect(["backupDir" in refused, "backupDir" in miss]).toEqual([false, false]);
        expect(emptyBackupDirs(path.join(base, "scratch"))).toEqual([]);
        expect(read("edits/whole.ts")).toBe("export const whole = 1;\n");
    });

    test("a deleted file is a plain path in written, and its action says it was deleted", async () => {
        put("edits/gone.ts", "export const gone = 1;\n");
        const child = await cli(["--edits", "-", "--json", "--cwd", path.join(base, "edits")], {
            cwd: base,
            stdin: JSON.stringify([{ file: "gone.ts", delete: true }]),
        });

        expect(child.status).toBe(0);
        const report = reportOf(child);
        expect(report).toMatchObject({
            ok: true,
            written: ["gone.ts"],
            files: [{ file: "gone.ts", action: "deleted" }],
        });
        expect(fs.existsSync(path.join(base, "edits", "gone.ts"))).toBe(false);
    });
});

describe("a git fixture: --find, --rename-module, --rollback and an untracked gitMove", () => {
    let repo = "";
    let backupDir = "";

    const git = async (...args: string[]): Promise<string> => {
        const quiet = [
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.com",
            "-c",
            "core.hooksPath=/dev/null",
        ];
        const child = await spawn(["git", ...quiet, "-c", "commit.gpgsign=false", ...args], { cwd: repo });
        if (child.status !== 0) {
            throw new Error(`git ${args.join(" ")}: ${child.stdout}${child.stderr}`);
        }

        // trimEnd, not trim: a porcelain line can start with a space.
        return child.stdout.trimEnd();
    };

    beforeAll(async () => {
        repo = path.join(base, "repo");
        put("repo/Foo.ts", 'export class Foo {\n    readonly name = "foo";\n}\n');
        put("repo/use.ts", USE_TS);
        put(
            "repo/lib/deep.ts",
            'import { Foo } from "../Foo";\n\nexport const kind = (value: Foo): string => value.name;\n'
        );
        await git("init", "-q");
        await git("add", ".");
        await git("commit", "-q", "-m", "fixture");
    });

    test("--find --json answers one ReconReport: the files that name Foo, with counts and the declaring file", async () => {
        const child = await cli(["--find", "Foo", "--roots", ".", "--json", "--cwd", repo], { cwd: base });

        expect(child.status).toBe(0);
        const report: ReconReport = JSON.parse(child.stdout);
        expect(report).toEqual({
            v: 1,
            pattern: "Foo",
            roots: ["."],
            total: 7,
            files: [
                { file: "Foo.ts", count: 1, declares: true, lines: [expect.stringMatching(/^\d+: .*Foo/)] },
                {
                    file: "lib/deep.ts",
                    count: 3,
                    declares: false,
                    lines: [
                        '1: import { Foo } from "../Foo";',
                        "3: export const kind = (value: Foo): string => value.name;",
                    ],
                },
                { file: "use.ts", count: 3, declares: false, lines: expect.any(Array) },
            ],
        });
    });

    test("--rename-module - renames the symbol, the file and every …/Foo specifier, staged as a git rename", async () => {
        const params = { file: "Foo.ts", symbol: "Foo", to: "Bar", roots: ["."] };
        let child = await cli(["--rename-module", "-", "--json", "--cwd", repo], {
            cwd: base,
            stdin: JSON.stringify(params),
        });

        expect(child.status).toBe(0);
        const report = reportOf(child);
        expect(report).toMatchObject({ ok: true, written: ["Bar.ts", "lib/deep.ts", "use.ts"] });
        expect(report.files[0]).toMatchObject({ file: "Foo.ts", renamedTo: "Bar.ts", action: "renamed" });
        expect(report.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256Before ?? ""))).toBe(true);
        expect(report.files.flatMap((file) => file.ops).every((op) => op.expected === op.found)).toBe(true);
        expect((await git("status", "--porcelain")).split("\n")).toEqual([
            "RM Foo.ts -> Bar.ts",
            " M lib/deep.ts",
            " M use.ts",
        ]);
        expect(read("repo/use.ts")).toBe('import { Bar } from "./Bar";\n\nexport const made = new Bar();\n');
        expect(read("repo/lib/deep.ts")).toContain('import { Bar } from "../Bar";');
        expect(read("repo/Bar.ts")).toContain("export class Bar {");
        // Every file carries its full diff on a real run, whose own level is "none" (D6).
        expect(report.files.map((file) => file.diff !== undefined)).toEqual([true, true, true]);
        expect(report.files[2].diff).toContain('+ import { Bar } from "./Bar";');
        backupDir = report.backupDir ?? "";
        expect(backupDir.startsWith(path.join(base, "scratch"))).toBe(true);
        // A run that writes reports the backupDir, and the folder holds the manifest and the originals.
        expect(fs.readdirSync(backupDir)).toEqual(
            expect.arrayContaining(["fable-replace-manifest.json", "0000-Foo.ts"])
        );
        child = await cli(["--rollback", backupDir], { cwd: repo });

        expect(child.status).toBe(0);
        expect(await git("status", "--porcelain")).toBe("");
        expect(read("repo/use.ts")).toBe(USE_TS);
        expect(fs.existsSync(path.join(repo, "Bar.ts"))).toBe(false);
    });

    test("rollback preserves a later staged version of a renamed file", async () => {
        const original = read("repo/Foo.ts");
        const renamed = await cli(["--rename-module", "-", "--json", "--cwd", repo], {
            cwd: base,
            stdin: JSON.stringify({ file: "Foo.ts", symbol: "Foo", to: "Bar", roots: ["."] }),
        });
        expect(renamed.status).toBe(0);
        const backup = reportOf(renamed).backupDir ?? "";
        try {
            put("repo/Bar.ts", "export const laterChange = 2;\n");
            await git("add", "Bar.ts");
            const index = await git("ls-files", "--stage");
            const undone = await cli(["--rollback", backup], { cwd: repo });
            expect(undone.status).toBe(1);
            expect(await git("ls-files", "--stage")).toBe(index);
            expect(read("repo/Bar.ts")).toBe("export const laterChange = 2;\n");
            expect(fs.existsSync(path.join(repo, "Foo.ts"))).toBe(false);
        } finally {
            await git("reset", "-q", "--", "Foo.ts", "Bar.ts");
            fs.renameSync(path.join(repo, "Bar.ts"), path.join(repo, "Foo.ts"));
            put("repo/Foo.ts", original);
            put("repo/use.ts", USE_TS);
            put(
                "repo/lib/deep.ts",
                'import { Foo } from "../Foo";\n\nexport const kind = (value: Foo): string => value.name;\n'
            );
        }
    });

    test("an untracked file with gitMove is renamed as before, and its WARNING is in the report, not on stderr", async () => {
        put("repo/loose.ts", "export const loose = 1;\n");
        const edits = [{ file: "loose.ts", renameTo: "kept.ts", gitMove: true }];
        const child = await cli(["--edits", "-", "--json", "--cwd", repo], { cwd: base, stdin: JSON.stringify(edits) });

        expect(child.status).toBe(0);
        expect(reportOf(child)).toMatchObject({
            ok: true,
            written: ["kept.ts"],
            warnings: ["loose.ts: renamed without git mv (git does not track it)."],
        });
        expect(child.stderr).toBe("");
        expect(await git("status", "--porcelain")).toBe("?? kept.ts");
    });
});
describe("a copy marker through the spec door", () => {
    const SRC =
        "export const keep = 1;\n\n/** Adds. */\nexport function add(a: number, b: number): number {\n    return a + b;\n}\n";
    const spec = (extra: string): string => `@@ src.ts\n<<< copy to=dst.ts ${extra}\n>>>\n`;

    test("a dry run prints the located lines and hash, a real run pastes and leaves the source alone", async () => {
        put("copy/src.ts", SRC);
        put("copy/dst.ts", "export const other = 2;\n");
        const cwd = path.join(base, "copy");
        const dry = await cli(["--json", "--dry", "--cwd", cwd], { cwd: base, stdin: spec("symbol=add") });

        expect(dry.status).toBe(0);
        const op = reportOf(dry).files[0].ops[0];
        expect(op.desc).toContain("copy add (src.ts:3-6, sha256 ");
        // The JSON report carries the pin as a field, so a caller never parses the description.
        expect(op.pasted).toMatchObject({ mode: "copy", from: "src.ts", lines: [3, 6] });
        const hash = op.pasted?.sha256.slice(0, 12) ?? "";
        expect(op.desc).toContain(hash);

        const real = await cli(["--json", "--cwd", cwd], { cwd: base, stdin: spec(`lines=3-6 sha256=${hash}`) });
        expect(real.status).toBe(0);
        expect(read("copy/src.ts")).toBe(SRC);
        expect(read("copy/dst.ts")).toContain("/** Adds. */\nexport function add(a: number, b: number): number {");
    });

    test("a stale sha256 refuses the run with exit 2 and writes nothing", async () => {
        put("copy2/src.ts", `// shifted\n${SRC}`);
        put("copy2/dst.ts", "export const other = 2;\n");
        const child = await cli(["--json", "--cwd", path.join(base, "copy2")], {
            cwd: base,
            stdin: spec("lines=3-6 sha256=0123456789ab"),
        });

        expect(child.status).toBe(2);
        expect(child.stdout).toContain("the file changed since it was read");
        expect(read("copy2/dst.ts")).toBe("export const other = 2;\n");
    });

    test("at=replace takes the target declaration from the body", async () => {
        put("copy3/src.ts", SRC);
        put("copy3/dst.ts", "/** Old. */\nexport function add(): number {\n    return 0;\n}\n");
        const child = await cli(["--json", "--cwd", path.join(base, "copy3")], {
            cwd: base,
            stdin: "@@ src.ts\n<<< copy to=dst.ts symbol=add at=replace\nadd\n>>>\n",
        });

        expect(child.status).toBe(0);
        expect(read("copy3/dst.ts")).toBe(
            "/** Adds. */\nexport function add(a: number, b: number): number {\n    return a + b;\n}\n"
        );
    });
});

describe("the requests around an edit", () => {
    let dir = "";

    const git = async (...args: string[]): Promise<number> => {
        const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"];
        const plain = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"];
        return (await spawn(["git", ...identity, ...plain, ...args], { cwd: dir })).status;
    };

    const ask = async (
        args: string[],
        input?: unknown
    ): Promise<{ status: number; answer: Record<string, unknown> }> => {
        const child = await cli([...args, "--json", "--cwd", dir], {
            cwd: base,
            stdin: input === undefined ? undefined : JSON.stringify(input),
        });
        expect(child.stderr).toBe("");
        return { status: child.status, answer: JSON.parse(child.stdout) };
    };

    beforeAll(async () => {
        dir = path.join(base, "around");
        put("around/value.ts", "export const value = 1;\n");
        put("around/check.ts", 'import { value } from "./value";\n\nprocess.exit(value === 2 ? 0 : 1);\n');
        await git("init", "-q", "-b", "main");
        await git("add", ".");
        await git("commit", "-q", "-m", "fixture");
    });

    test("one flat edit answers short, and its undo id takes it back once", async () => {
        const edit = { file: "value.ts", find: "value = 1", replace: "value = 2" };
        const { status, answer } = await ask(["--edits", "-", "--report", "short"], edit);
        expect(status).toBe(0);
        expect(answer).toEqual({ v: 1, ok: true, wrote: ["value.ts:1 +1 -1"], undo: answer.undo });
        expect(read("around/value.ts")).toBe("export const value = 2;\n");

        const undone = await ask(["--undo", String(answer.undo)]);
        expect(undone).toMatchObject({ status: 0, answer: { ok: true, restored: [path.join(dir, "value.ts")] } });
        expect(read("around/value.ts")).toBe("export const value = 1;\n");

        const unknown = await ask(["--undo", "cli-0-nobody"]);
        expect(unknown).toMatchObject({ status: 2, answer: { ok: false } });
    });

    test("without --check only the asked bytes land: no import, no format; whole lines land without an empty one", async () => {
        put("around/use.ts", "export const a = 1;\n");
        const edit = { file: "use.ts", insertAfter: "a = 1;", text: "export const  b = value;\n" };
        const plain = await ask(["--edits", "-", "--report", "short"], edit);
        expect(plain.answer.wrote).toEqual(["use.ts:2 +1 -0"]);
        expect(read("around/use.ts")).toBe("export const a = 1;\nexport const  b = value;\n");
    });
    test("--temporarily answers how the command ended and leaves the old bytes, for a pass and for a fail", async () => {
        const edit = { file: "value.ts", find: "value = 1", replace: "value = 2" };
        const passed = await ask(["--edits", "-", "--temporarily", `"${process.execPath}" check.ts`], edit);
        expect(passed).toMatchObject({ status: 0, answer: { ok: true, exitCode: 0, commandExit: 0, restored: 1 } });

        const unchecked = await ask(
            ["--edits", "-", "--temporarily", `"${process.execPath}" check.ts`, "--check", "none"],
            edit
        );
        expect(unchecked).toMatchObject({ status: 0, answer: { ok: true, restored: 1 } });
        const checked = await ask(
            ["--edits", "-", "--temporarily", `"${process.execPath}" check.ts`, "--check", "full"],
            edit
        );
        expect(checked).toMatchObject({ status: 2, answer: { ok: false } });

        const wrong = { ...edit, replace: "value = 3" };
        const failed = await ask(["--edits", "-", "--temporarily", `"${process.execPath}" check.ts`], wrong);
        expect(failed).toMatchObject({ status: 1, answer: { ok: false, exitCode: 1, expected: "pass" } });
        // exitCode is the CLI's status, as in every other answer: the command's 3 does not mean "files stay written".
        const three = await ask(["--edits", "-", "--temporarily", "exit 3"], edit);
        expect(three).toMatchObject({ status: 1, answer: { exitCode: 1, commandExit: 3 } });
        // A caller that stops waiting after a while still learns how it ended, with the files back.
        const slow = await ask(["--edits", "-", "--temporarily", "sleep 20", "--time-limit-ms", "1500"], edit);
        expect(slow).toMatchObject({ status: 1, answer: { ok: false, restored: 1 } });
        expect(slow.answer.unknown).toContain("timed out");
        const proof = await ask(["--prove", "-", "--time-limit-ms", "1500"], {
            test: "sleep 20",
            without: ["value.ts"],
        });
        expect(proof).toMatchObject({ status: 1, answer: { ok: false, proven: false } });
        expect(read("around/value.ts")).toBe("export const value = 1;\n");
    });

    test("a command never sees the variables that the MCP tool gave this process", async () => {
        put(
            "around/env-check.ts",
            "process.exit(process.env.FABLE_REPLACE_CONTROL_RECEIPT || process.env.FABLE_REPLACE_CONTROL_OWNER ? 3 : 0);\n"
        );
        env.FABLE_REPLACE_CONTROL_RECEIPT = path.join(base, "probe.json");
        env.FABLE_REPLACE_CONTROL_OWNER = "owner";
        try {
            const edit = { file: "value.ts", find: "value = 1", replace: "value = 2" };
            const run = await ask(["--edits", "-", "--temporarily", `"${process.execPath}" env-check.ts`], edit);
            expect(run).toMatchObject({ status: 0, answer: { ok: true, exitCode: 0 } });
        } finally {
            delete env.FABLE_REPLACE_CONTROL_RECEIPT;
            delete env.FABLE_REPLACE_CONTROL_OWNER;
        }
    });

    test("--prove shows what the test printed when it fails with the change too", async () => {
        put("around/value.ts", "export const value = 2;\n");
        put("around/always-fails.ts", 'console.error("Expected: 5"); process.exit(1);\n');
        const input = { test: `"${process.execPath}" always-fails.ts`, without: ["value.ts"] };
        const { answer } = await ask(["--prove", "-"], input);
        expect(answer).toMatchObject({ proven: false, with: { exitCode: 1, failure: ["Expected: 5"] } });
    });

    test("--prove runs the test against the committed content of a file and against the new one", async () => {
        put("around/value.ts", "export const value = 2;\n");
        const input = { test: `"${process.execPath}" check.ts`, without: ["value.ts"] };
        const { status, answer } = await ask(["--prove", "-"], input);
        expect(answer).toMatchObject({ ok: true, proven: true, without: { exitCode: 1 }, with: { exitCode: 0 } });
        expect(status).toBe(0);
        expect(read("around/value.ts")).toBe("export const value = 2;\n");

        const refused = await ask(["--prove", "-"], { ...input, wihtout: [] });
        expect(refused).toMatchObject({ status: 2 });
        expect(String(refused.answer.error)).toContain("wihtout");
        put("around/value.ts", "export const value = 1;\n");
    });

    test("--conflicts lists both sides, and --resolve writes the answer and names the lost line", async () => {
        await git("checkout", "-q", "-b", "side");
        put("around/value.ts", "export const value = 20;\n");
        await git("commit", "-q", "-am", "side");
        await git("checkout", "-q", "main");
        put("around/value.ts", "export const value = 10;\n");
        await git("commit", "-q", "-am", "main");
        expect(await git("merge", "side")).not.toBe(0);

        const { answer: list } = await ask(["--conflicts"]);
        const [conflict] = list.conflicts as { id: string; file: string }[];
        expect(conflict.file).toBe("value.ts");

        const { answer: shown } = await ask(["--conflicts", "--only", conflict.id]);
        expect(shown.conflicts).toEqual(list.conflicts);

        const unknown = await ask(["--resolve", "-"], { resolve: { [conflict.id]: "theirs" }, edit: [] });
        expect(unknown.status).toBe(2);
        expect(String(unknown.answer.error)).toContain("does not know edit");

        // The shape of a tool call: the answers, and an edit that sees the resolved text.
        const edits = [{ file: "value.ts", append: "export const more = 1;\n" }];
        const input = { resolve: { [conflict.id]: "theirs" }, edits };
        const { status, answer } = await ask(["--resolve", "-", "--report", "short"], input);
        expect({ status, error: answer.error }).toEqual({ status: 0, error: undefined });
        expect(answer).toMatchObject({
            ok: true,
            lost: [{ id: conflict.id, side: "ours", lines: ["export const value = 10;"] }],
        });
        expect(read("around/value.ts")).toBe("export const value = 20;\nexport const more = 1;\n");
        expect(await git("diff", "--diff-filter=U", "--name-only", "--exit-code")).not.toBe(0);
    });

    test("flags that would be dropped beside each other are refused", async () => {
        const refused = [
            ["--edits", "-", "--expect", "fail"],
            ["--edits", "-", "--temporarily", "true", "--dry"],
            ["--conflicts", "--undo", "x"],
            ["--undo", "x", "--dry"],
            ["--conflicts", "--verify", "true"],
            ["--prove", "-", "--check", "full"],
            ["--edits", "-", "--only", "c1-0000"],
            ["--edits", "-", "--check", "slow"],
            ["--edits", "-", "--time-limit-ms", "2m"],
            ["--edits", "-", "--report", "long"],
        ];
        const answers = await Promise.all(refused.map((args) => ask(args, [])));
        for (const { status, answer } of answers) {
            expect(status).toBe(2);
            expect(String(answer.error)).toContain("Nothing was done");
        }
    });
});
