/**
 * `enhanceHelp` prints a subcommand's options in its parent's help, and that block does its own
 * layout rather than going through commander's wrapper.
 *
 * It used to emit each description on a single line however long it was. `tools spotify play
 * plan --help` produced a 263-character line for `--from`, which names all five seed sources
 * inline, so the help for the flag a new user most needs was the one that wrapped worst.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enhanceHelp } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import {
    DEFAULT_EXEC_TIMEOUT_MS,
    deadlineMessage,
    Executor,
    formatMissingEnumHelp,
    maskedArgv,
    PLAIN_OUTPUT_ENV,
    resolveExecDeadline,
    setSuggestCommandProgram,
    spawnLabel,
    suggestCommand,
    suggestEnumFlag,
} from "@genesiscz/utils/cli/executor";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { env } from "@genesiscz/utils/env";
import { isProcessAlive } from "@genesiscz/utils/process-alive";
import { Command } from "commander";

const LONG =
    "which tracks to seed — top: most played songs; gems: played often, barely streamed by " +
    "anyone else; forgotten: loved once, silent for months; unplayed: liked but never actually " +
    "played; recent: most recently added to the library";

/**
 * `helpInformation()` deliberately excludes `addHelpText` hooks, and the block under test IS
 * such a hook, so the help has to be captured the way a user receives it: through the writer.
 */
function helpWithSubcommandOptions(): string {
    const program = new Command("root").exitOverride();
    program.command("child").description("a child").option("--from <source>", LONG).option("--short <n>", "brief");
    enhanceHelp(program);

    let captured = "";
    program.configureOutput({
        writeOut: (text) => {
            captured += text;
        },
    });
    program.outputHelp();

    return captured;
}

describe("enhanceHelp subcommand options", () => {
    test("lists the subcommand's options in the parent help", () => {
        const help = helpWithSubcommandOptions();

        expect(help).toContain("Subcommand Options");
        expect(help).toContain("--from <source>");
        expect(help).toContain("--short <n>");
    });

    test("wraps a long description instead of emitting one enormous line", () => {
        const longest = Math.max(
            ...helpWithSubcommandOptions()
                .split("\n")
                .map((l) => l.length)
        );

        // The description alone is over 230 characters, so an unwrapped line is unmistakable.
        expect(longest).toBeLessThanOrEqual(120);
    });

    test("keeps the whole description, only broken across lines", () => {
        const help = helpWithSubcommandOptions();
        // Collapse the layout back down: every word must have survived the wrap.
        const flat = help.replace(/\s+/g, " ");

        for (const phrase of ["most played songs", "silent for months", "most recently added to the library"]) {
            expect(flat).toContain(phrase);
        }
    });

    /**
     * Commander appends `(default: …)` at render time from `option.defaultValue`; it is not
     * part of `option.description`. Reading only the description gave two renderers that
     * disagreed about the SAME option: the per-command help showed the default, the parent's
     * summary did not. A usability tester could not tell whether `--from` was required and
     * had to make an extra help call to find out.
     */
    test("shows option defaults, the way commander's own help does", () => {
        const program = new Command("root").exitOverride();
        program.command("child").description("a child").option("--from <source>", "where to seed from", "top");
        enhanceHelp(program);

        let captured = "";
        program.configureOutput({
            writeOut: (text) => {
                captured += text;
            },
        });
        program.outputHelp();

        expect(captured).toContain('default: "top"');
    });

    test("an option with no default gains no default text", () => {
        const program = new Command("root").exitOverride();
        program.command("child").description("a child").option("--plain <x>", "no default here");
        enhanceHelp(program);

        let captured = "";
        program.configureOutput({
            writeOut: (text) => {
                captured += text;
            },
        });
        program.outputHelp();

        expect(captured).toContain("no default here");
        expect(captured).not.toContain("default:");
    });

    test("indents continuation lines past the flag column", () => {
        const lines = helpWithSubcommandOptions().split("\n");
        const start = lines.findIndex((l) => l.includes("--from <source>"));

        expect(start).toBeGreaterThan(-1);

        // The line after the flag is a continuation of the same description, so it must be
        // blank in the flag column rather than starting where a new flag would.
        const continuation = lines[start + 1]!;
        expect(continuation).toMatch(/^\s{20,}\S/);
        expect(continuation).not.toContain("--");
    });
});

/**
 * `suggestCommand` rebuilds a command line out of raw argv, and `--verbose fetch` has the same
 * shape as `--env test`: one flag, one bare word. It used to read every bare word after a flag
 * as that flag's value, so a boolean flag ate whatever followed it.
 *
 * `runTool` puts boolean `-v/--verbose` and `--readme` on EVERY tool, which made this reachable
 * everywhere rather than theoretical: `tools timely -v login` printed
 * `tools timely -v login login api-key`, a doubled subcommand that does not run.
 */
function programWithGlobals(): Command {
    const program = new Command("tools x");
    program.option("-v, --verbose", "boolean, like runTool's").option("--env <name>", "takes a value");
    program.command("fetch").option("--raw", "boolean").option("--session <id>", "takes a value");
    program.command("search");

    return program;
}

type Modifications = NonNullable<Parameters<typeof suggestCommand>[1]>;

function suggestWithArgv(tail: string[], modifications: Modifications): string {
    const saved = process.argv;
    process.argv = ["bun", "script", ...tail];

    try {
        return suggestCommand("tools x", modifications);
    } finally {
        process.argv = saved;
    }
}

describe("suggestCommand", () => {
    afterEach(() => {
        setSuggestCommandProgram(undefined);
    });

    test("a subcommand missing from the tool name is added back, and one already in it is not doubled", () => {
        const saved = process.argv;
        process.argv = ["bun", "script", "commits", "--group-by", "dya"];

        try {
            const modifications = { remove: ["--group-by"], add: ["--group-by", "day"], subcommand: ["commits"] };
            expect(suggestCommand("tools git", modifications)).toBe("tools git commits --group-by day");
            expect(suggestCommand("tools git commits", modifications)).toBe("tools git commits --group-by day");
        } finally {
            process.argv = saved;
        }
    });

    test("a boolean global flag does not swallow the subcommand", () => {
        setSuggestCommandProgram(programWithGlobals());

        expect(suggestWithArgv(["--verbose", "fetch", "--env", "test"], { replaceCommand: ["search"] })).toBe(
            "tools x --verbose search"
        );
    });

    test("a value-taking global flag still carries its value over", () => {
        setSuggestCommandProgram(programWithGlobals());

        expect(suggestWithArgv(["--env", "test", "fetch"], { replaceCommand: ["search"] })).toBe(
            "tools x --env test search"
        );
    });

    test("the combined --flag=value form does not also eat the next token", () => {
        setSuggestCommandProgram(programWithGlobals());

        expect(suggestWithArgv(["--env=test", "fetch"], { replaceCommand: ["search"] })).toBe(
            "tools x --env=test search"
        );
    });

    // Commander lets only the last flag of a short cluster take a value, and `-vv` is the
    // documented way to raise verbosity twice.
    test("a short-flag cluster is judged by its last flag", () => {
        setSuggestCommandProgram(programWithGlobals());

        expect(suggestWithArgv(["-vv", "fetch"], { replaceCommand: ["search"] })).toBe("tools x -vv search");
    });

    test("`--` ends the global options, so a wrapped command is not mistaken for one", () => {
        setSuggestCommandProgram(programWithGlobals());

        expect(suggestWithArgv(["--unknown", "--", "bash", "-c", "echo hi"], { replaceCommand: ["search"] })).toBe(
            "tools x --unknown search"
        );
    });

    test("keepFlags keeps a boolean flag without the token beside it", () => {
        setSuggestCommandProgram(programWithGlobals());

        expect(
            suggestWithArgv(["fetch", "--raw", "somefile"], { replaceCommand: ["search"], keepFlags: ["--raw"] })
        ).toBe("tools x --raw search");
    });

    // `tools stash -v save mystash` used to suggest `tools stash save -v save mystash --mode
    // all`: the strip only matched at position 0, so a leading global flag hid the subcommand.
    test("the subcommand strip looks past a leading global flag", () => {
        setSuggestCommandProgram(programWithGlobals());

        // "tools x" does not end with "fetch", so the stripped subcommand is put back after the tool name.
        expect(suggestWithArgv(["-v", "fetch", "mine"], { subcommand: ["fetch"], add: ["--raw"] })).toBe(
            "tools x fetch -v mine --raw"
        );
    });

    test("removing a boolean flag keeps the token after it", () => {
        setSuggestCommandProgram(programWithGlobals());

        expect(suggestWithArgv(["--verbose", "fetch"], { remove: ["--verbose"] })).toBe("tools x fetch");
    });

    test("removing a value-taking flag drops its value too", () => {
        setSuggestCommandProgram(programWithGlobals());

        expect(suggestWithArgv(["--env", "test", "fetch"], { remove: ["--env"] })).toBe("tools x fetch");
    });

    test("removing the combined --flag=value form drops exactly one token", () => {
        setSuggestCommandProgram(programWithGlobals());

        expect(suggestWithArgv(["--env=test", "fetch"], { remove: ["--env"] })).toBe("tools x fetch");
    });

    // Nothing outside runTool registers a program, so the pre-existing guess has to stand there.
    test("without a registered program, a flag is still assumed to take a value", () => {
        expect(suggestWithArgv(["--verbose", "fetch"], { replaceCommand: ["search"] })).toBe(
            "tools x --verbose fetch search"
        );
    });
});

describe("formatMissingEnumHelp", () => {
    test("names every possible value and prints the suggestion on the next line", () => {
        expect(
            formatMissingEnumHelp({
                flag: "--detail",
                values: ["phases", "all"],
                suggestion: "tools config profiling --detail phases",
            })
        ).toBe("--detail requires a value. Possible: phases, all\ntools config profiling --detail phases");
    });
});

describe("suggestEnumFlag", () => {
    afterEach(() => {
        setSuggestCommandProgram(undefined);
    });

    test("replaces a bare flag with flag plus the first possible value", () => {
        const program = new Command("tools x");
        program.command("profiling").option("--scopes [list]", "names");
        setSuggestCommandProgram(program);

        const saved = process.argv;
        process.argv = ["bun", "script", "profiling", "--scopes"];

        try {
            expect(
                suggestEnumFlag("tools x profiling", "--scopes", ["claude-history", "du"], {
                    subcommand: ["profiling"],
                })
            ).toBe(
                "--scopes requires a value. Possible: claude-history, du\ntools x profiling --scopes claude-history"
            );
        } finally {
            process.argv = saved;
        }
    });
});

describe("suggestEnumFlag positional", () => {
    test("a positional value is swapped where it stands; the words around it stay", () => {
        const saved = process.argv;
        process.argv = ["bun", "script", "config", "default", "set", "bogus", "model-x", "--app", "a"];

        try {
            expect(
                suggestEnumFlag("tools ai config default set", "<task>", ["chat", "embed"], {
                    subcommand: ["config", "default", "set"],
                    given: "bogus",
                }).split("\n")[1]
            ).toBe("tools ai config default set chat model-x --app a");
        } finally {
            process.argv = saved;
        }
    });
});

describe("pickEnumFlag", () => {
    /** Runs a pick with no terminal on stdin and the given argv; returns the result, stderr and exit code. */
    async function pickWithoutTerminal<T>(argv: string[], run: () => Promise<T>) {
        const saved = {
            write: process.stderr.write.bind(process.stderr),
            tty: process.stdin.isTTY,
            exitCode: process.exitCode,
            argv: process.argv,
        };
        const stderr: string[] = [];
        process.stderr.write = ((chunk: unknown) => {
            stderr.push(String(chunk));
            return true;
        }) as unknown as typeof process.stderr.write;
        process.stdin.isTTY = false;
        process.argv = ["bun", "script", ...argv];
        process.exitCode = 0;

        try {
            const value = await run();
            return { value, stderr: stderr.join(""), exitCode: process.exitCode };
        } finally {
            process.stderr.write = saved.write;
            process.stdin.isTTY = saved.tty;
            process.argv = saved.argv;
            process.exitCode = saved.exitCode;
        }
    }

    const flag = {
        tool: "tools question ask",
        subcommand: ["ask"],
        flag: "--format",
        values: ["human", "json"] as const,
    };

    test("absent gives the fallback, or undefined without one; a known value passes", async () => {
        const run = await pickWithoutTerminal(["ask"], async () => [
            await pickEnumFlag({ ...flag, given: undefined, fallback: "human" }),
            await pickEnumFlag({ ...flag, given: undefined }),
            await pickEnumFlag({ ...flag, given: "json" }),
        ]);

        expect(run.value).toEqual(["human", undefined, "json"]);
        expect(run.exitCode).toBe(0);
        expect(run.stderr).toBe("");
    });

    test("a typo is refused with the values and a filled command, exit 1, never the default", async () => {
        const run = await pickWithoutTerminal(["ask", "--format", "jsno"], () =>
            pickEnumFlag({ ...flag, given: "jsno", fallback: "human" })
        );

        expect(run.value).toBeNull();
        expect(run.exitCode).toBe(1);
        expect(run.stderr).toContain('--format does not accept "jsno". Possible: human, json');
        expect(run.stderr).toContain("--format human");
    });

    test("a bare flag without a terminal asks for a value, exit 1", async () => {
        const run = await pickWithoutTerminal(["ask", "--format"], () => pickEnumFlag({ ...flag, given: true }));

        expect(run.value).toBeNull();
        expect(run.exitCode).toBe(1);
        expect(run.stderr).toContain("--format requires a value. Possible: human, json");
    });
});

describe("spawnLabel", () => {
    test("names the program by its basename and keeps the first arguments", () => {
        expect(spawnLabel(["/usr/bin/git", "rev-parse", "--show-toplevel"])).toBe("git rev-parse --show-toplevel");
    });

    test("hides an argument that carries a credential", () => {
        expect(spawnLabel(["gh", "api", "-H", "Authorization: token abc123", "user"])).toBe("gh api -H *** user");
        expect(spawnLabel(["glab", "api", "--private-token=abc123"])).toBe("glab api ***");
        expect(spawnLabel(["client", "--password", "invented-credential", "go"])).toBe("client *** *** go");
        expect(spawnLabel(["C:\\tools\\gh.exe", "pr", "list"])).toBe("gh.exe pr list");
    });

    test("hides a URL credential and the value of -u user:password, and keeps a -u that is no credential", () => {
        expect(spawnLabel(["git", "clone", "https://alice:example123@example.com/repo.git"])).toBe(
            "git clone https://alice:[redacted]@example.com/repo.git"
        );
        expect(spawnLabel(["curl", "-u", "alice:example123", "https://example.com"])).toBe(
            "curl -u *** https://example.com"
        );
        expect(spawnLabel(["curl", "--user=alice:example123", "-ualice:example123", "-U", "proxy:example123"])).toBe(
            "curl *** *** -U ***"
        );
        expect(spawnLabel(["git", "push", "-u", "origin", "HEAD:main"])).toBe("git push -u origin HEAD:main");
    });

    test("hides a password whose user is empty, and the whole URL password when it holds an @", () => {
        expect(spawnLabel(["curl", "-u", ":example123", "--user=:example123", "-u:example123"])).toBe(
            "curl -u *** *** ***"
        );
        const label = spawnLabel(["git", "clone", "https://alice:first@second@example.com/repo"]);
        expect(label).toBe("git clone https://alice:[redacted]@example.com/repo");
        expect(spawnLabel(["git", "clone", "https://:example123@example.com/repo"])).toBe(
            "git clone https://:[redacted]@example.com/repo"
        );
    });

    test("cuts long and many arguments", () => {
        const label = spawnLabel(["gh", "api", "graphql", "-f", `query=${"x".repeat(200)}`, "a", "b", "c"]);
        expect(label.endsWith(" …")).toBe(true);
        expect(label.length).toBeLessThan(140);
    });
});

describe("toolCommand", () => {
    // Feature: one helper names every `tools …` command in hint text, so a renamed command is found by scripts/ci/check-tool-commands.ts.
    test("joins the tool, its subcommand path and the arguments", () => {
        expect(toolCommand("macos permissions build")).toBe("tools macos permissions build");
        expect(toolCommand("notify status", "--json")).toBe("tools notify status --json");
    });

    test("quotes an argument that contains a space", () => {
        expect(toolCommand("macos permissions open", "--pane", "full disk")).toBe(
            "tools macos permissions open --pane 'full disk'"
        );
    });
});

describe("Executor bounded calls", () => {
    test("keeps exact output when trim is false, including the leading space of a Git path", async () => {
        const command = [
            process.execPath,
            "-e",
            "process.stdout.write('  lead\\n'); process.stderr.write('  detail\\n');",
        ];
        const executor = new Executor();
        expect(await executor.exec(command, { trim: false })).toMatchObject({
            stdout: "  lead\n",
            stderr: "  detail\n",
        });
        expect(await executor.exec(command)).toMatchObject({ stdout: "lead", stderr: "detail" });
    });

    test("a resistant child cannot extend the advertised timeout to its natural exit", async () => {
        const executor = new Executor();
        const started = performance.now();

        await expect(
            executor.exec(
                [
                    process.execPath,
                    "-e",
                    "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(0), 1600); setInterval(() => {}, 1000);",
                ],
                { timeout: 300 }
            )
        ).rejects.toThrow("Command timed out after 300ms");

        expect(performance.now() - started).toBeLessThan(1_200);
    });

    test("a bounded normal command preserves environment and both output streams", async () => {
        const executor = new Executor({ env: { EXECUTOR_FIXTURE: "base" } });
        const result = await executor.exec(
            [
                process.execPath,
                "-e",
                "process.stdout.write(process.env.EXECUTOR_FIXTURE ?? 'missing'); process.stderr.write('diagnostic');",
            ],
            { timeout: 2_000, env: { EXECUTOR_FIXTURE: "call" } }
        );

        expect(result).toMatchObject({ success: true, exitCode: 0, stdout: "call", stderr: "diagnostic" });
    });

    // Decision 3 (D3, 2026-11-10): a bare 0 no longer means "no deadline"; it reads as unset and the default applies.
    test("a bare timeout 0 gets the default deadline, and still runs the command", async () => {
        expect(resolveExecDeadline(0, undefined)).toEqual({
            ms: DEFAULT_EXEC_TIMEOUT_MS,
            reason: null,
            source: "default",
        });
        expect(resolveExecDeadline(0, 250)).toEqual({ ms: 250, reason: null, source: "executor" });

        const result = await new Executor().exec([process.execPath, "-e", "process.stdout.write('ran')"], {
            timeout: 0,
        });

        expect(result).toMatchObject({ success: true, stdout: "ran" });
    });

    test("the call's bound wins over the executor's, which wins over the default", () => {
        expect(resolveExecDeadline(undefined, undefined)).toEqual({ ms: 60_000, reason: null, source: "default" });
        expect(resolveExecDeadline(undefined, { ms: 5_000, reason: "slow host" })).toEqual({
            ms: 5_000,
            reason: "slow host",
            source: "executor",
        });
        expect(resolveExecDeadline({ ms: 9_000, reason: "a clone" }, 5_000)).toEqual({
            ms: 9_000,
            reason: "a clone",
            source: "call",
        });
        expect(() => resolveExecDeadline({ ms: 0, reason: " " }, undefined)).toThrow("needs a reason");
        expect(() => resolveExecDeadline({ ms: -1, reason: "x" }, undefined)).toThrow("0 or a positive number");
    });

    test("the message names the command, the bound, its source, and for the default the fix", () => {
        const cmd = ["git", "fetch", "--token", "s3cret", "origin"];

        expect(deadlineMessage(resolveExecDeadline(undefined, undefined), cmd)).toBe(
            "Command timed out after 60000ms (the default deadline of an Executor call): git fetch *** *** origin. " +
                "A command that can run longer by design passes timeout: { ms, reason }."
        );
        expect(deadlineMessage(resolveExecDeadline({ ms: 600_000, reason: "a network fetch" }, undefined), cmd)).toBe(
            "Command timed out after 600000ms (this call's bound: a network fetch): git fetch *** *** origin"
        );
        expect(deadlineMessage(resolveExecDeadline(undefined, 300), cmd)).toBe(
            "Command timed out after 300ms (its Executor's bound): git fetch *** *** origin"
        );
    });

    test("the message and the kept argv hide URL credentials and the value of -u user:password", () => {
        const cmd = ["curl", "-u", "alice:example123", "https://alice:example123@example.com/repo"];

        expect(maskedArgv(cmd)).toEqual(["curl", "-u", "***", "https://alice:[redacted]@example.com/repo"]);
        expect(deadlineMessage(resolveExecDeadline(undefined, 300), cmd)).toBe(
            "Command timed out after 300ms (its Executor's bound): curl -u *** https://alice:[redacted]@example.com/repo"
        );
    });

    test("execOrThrow's message hides the credentials of the failed command", async () => {
        const error = await new Executor()
            .execOrThrow(["sh", "-c", "exit 3", "https://alice:example123@example.com/repo", "-u", "alice:example123"])
            .catch((caught: unknown) => caught);
        const message = error instanceof Error ? error.message : "";

        expect(message).toStartWith("Command failed: sh -c exit 3 https://alice:[redacted]@example.com/repo -u ***");
        expect(message).not.toContain("example123");
    });

    test("an executor-level bound expires and kills the whole process group, the grandchild too", async () => {
        const dir = mkdtempSync(join(tmpdir(), "exec-group-"));
        const pids = join(dir, "pids");
        const started = performance.now();

        // sh starts in milliseconds even under a loaded test run; bun -e took past a 400 ms bound there.
        await expect(
            new Executor({ timeout: 1_000 }).exec(["sh", "-c", 'sleep 30 & echo "$$ $!" > "$0"; wait', pids])
        ).rejects.toThrow("Command timed out after 1000ms (its Executor's bound)");
        expect(performance.now() - started).toBeLessThan(3_000);

        const [child, grandchild] = readFileSync(pids, "utf8").trim().split(" ").map(Number);
        // A killed process is reaped by its new parent (launchd) a moment after the group signal.
        for (let wait = 0; wait < 20 && (isProcessAlive(child) || isProcessAlive(grandchild)); wait++) {
            await Bun.sleep(50);
        }

        expect([isProcessAlive(child), isProcessAlive(grandchild)]).toEqual([false, false]);
    });

    test("{ ms: 0, reason } sets no deadline, even under a short executor bound", async () => {
        const result = await new Executor({ timeout: 100 }).exec(
            [process.execPath, "-e", "setTimeout(() => process.stdout.write('done'), 400)"],
            { timeout: { ms: 0, reason: "the test waits on purpose" } }
        );

        expect(result).toMatchObject({ success: true, stdout: "done" });
    });

    test("an explicit { ms, reason } is honoured over the executor's bound", async () => {
        const result = await new Executor({ timeout: 100 }).exec(
            [process.execPath, "-e", "setTimeout(() => process.stdout.write('done'), 400)"],
            { timeout: { ms: 5_000, reason: "the test needs more than 100 ms" } }
        );

        expect(result).toMatchObject({ success: true, stdout: "done" });
    });

    test("execOrThrow passes the call's bound through", async () => {
        await expect(
            new Executor().execOrThrow([process.execPath, "-e", "setInterval(() => {}, 1000)"], undefined, {
                timeout: { ms: 300, reason: "a test bound" },
            })
        ).rejects.toThrow("this call's bound: a test bound");
    });

    test("trim false keeps the leading space of NUL-delimited output, and the default still trims", async () => {
        const script = "process.stdout.write(' lead.txt\\0next.txt\\0\\n')";
        const raw = await new Executor().exec([process.execPath, "-e", script], { trim: false });
        const trimmed = await new Executor().exec([process.execPath, "-e", script]);

        expect(raw.stdout).toBe(" lead.txt\0next.txt\0\n");
        expect(trimmed.stdout).toBe("lead.txt\0next.txt\0");
    });
});

describe("PLAIN_OUTPUT_ENV", () => {
    // A hub started from a GenesisTools terminal inherits CLICOLOR_FORCE=1, and gh then colours its JSON into a pipe.
    test("a child whose output is parsed sees no forced colour, whatever the parent set", async () => {
        await env.testing.withOverrides({ CLICOLOR_FORCE: "1", FORCE_COLOR: "1" }, async () => {
            const res = await new Executor({ env: PLAIN_OUTPUT_ENV }).exec([
                "sh",
                "-c",
                'printf "%s %s %s" "${CLICOLOR_FORCE-unset}" "${FORCE_COLOR-unset}" "${NO_COLOR-unset}"',
            ]);
            expect(res.stdout).toBe("unset unset 1");
        });
    });
});
