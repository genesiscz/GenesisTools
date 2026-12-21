/**
 * The run card every babysit script reads: `<run dir>/run.json`, written by the lead at the start of a run.
 * The run dir comes from `--run <dir>` or `BABYSIT_RUN`. Only `vault` and `judge` have no sensible default.
 *
 *   { "vault": "<notes folder of this run>", "judge": "Claude Opus 5.5", "repo": "owner/name",
 *     "worktrees": "<dir>", "prs": [...], ... }
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";

export interface RunCard {
    /** The run folder: run.json, ledger.jsonl, briefs, logs. */
    dir: string;
    /** owner/name of the GitHub repository. */
    repo: string;
    /** The main checkout (the parent of the git common dir). */
    main: string;
    /** Where reply files, summaries and the rendered ledger go. */
    vault: string;
    /** The name the round summary credits as judge. */
    judge: string;
    /** Parent folder of the per-PR worker worktrees (`bs-<N>`). */
    worktrees: string;
    /** Publication requires true or an explicit --post; absent permission means ask. */
    post?: boolean | "ask";
    /**
     * The checks of a repository whose checks are not GenesisTools' (run.json `verify`). A string is a bullet of the
     * worker brief; an array is a command (argument list) that the brief names and land.ts runs. Unset: fill-brief
     * writes GenesisTools' test, typecheck, Biome and lint-rules commands.
     */
    verify?: Array<string | string[]>;
}

export function flag(name: string): string | undefined {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
}

export function has(name: string): boolean {
    return process.argv.includes(name);
}

/** What a command line may hold besides `--run <dir>` and PR numbers. */
export interface PrArgSpec {
    usage: string;
    /** Flags that take a value. */
    values?: readonly string[];
    switches?: readonly string[];
}

/** The PR numbers of a command line, `7` or `#7`. No number, or an argument the script does not know, is an error. */
export function parsePrArgs(argv: readonly string[], spec: PrArgSpec): string[] {
    const prs: string[] = [];

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];

        if (arg === "--run" || spec.values?.includes(arg)) {
            i++;

            if (argv[i] === undefined || argv[i].startsWith("--")) {
                throw new Error(`${arg} needs a value`);
            }
        } else if (/^#?\d+$/.test(arg)) {
            prs.push(arg.replace("#", ""));
        } else if (!spec.switches?.includes(arg)) {
            throw new Error(`unknown argument ${arg}`);
        }
    }

    if (prs.length === 0) {
        throw new Error("no PR number");
    }

    return prs;
}

/** `parsePrArgs` of this process; a wrong command line prints the usage and exits 2, so a check never passes on nothing. */
export function prArgs(spec: PrArgSpec): string[] {
    try {
        return parsePrArgs(process.argv.slice(2), spec);
    } catch (error) {
        console.error(`✖ ${error instanceof Error ? error.message : String(error)}\n${spec.usage}`);
        process.exit(2);
    }
}

/** Every value of a flag that may repeat. */
export function flagValues(name: string): string[] {
    return process.argv.flatMap((arg, i, all) => (arg === name && all[i + 1] ? [all[i + 1]] : []));
}

/** Exit code a launch reports when its deadline stopped the command, as coreutils `timeout` does. */
export const DEADLINE_EXIT = 124;

export interface DeadlineSpawn {
    cwd?: string;
    /** Bytes for the child's stdin. Without them stdin is closed, so a prompt cannot wait for input. */
    stdin?: Uint8Array;
    env?: Record<string, string | undefined>;
    timeoutMs: number;
}

/**
 * The one spawn every babysit launcher shares: pipes, the process env and a deadline that kills the child. A caller
 * decides only how an expired deadline shows (`launch` returns DEADLINE_EXIT, `spawnGit` throws).
 */
export function spawnWithDeadline(cmd: string[], options: DeadlineSpawn) {
    return Bun.spawnSync(cmd, {
        cwd: options.cwd,
        stdin: options.stdin ?? "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: options.env ?? env.getProcessEnv(),
        timeout: options.timeoutMs,
        killSignal: "SIGKILL",
    });
}

/**
 * Run one command with a deadline. Every babysit launcher passes one sized for its slowest legitimate call, so a stuck
 * push, gate or `gh` call stops that script with a message instead of holding it until someone stops it. `out` is
 * stdout and stderr together; a stopped command ends it with a line that names the deadline.
 */
export function launch(
    cmd: string[],
    options: { cwd?: string; timeoutMs: number }
): { code: number; stdout: string; out: string } {
    const p = spawnWithDeadline(cmd, options);
    const stdout = p.stdout.toString();
    const out = `${stdout}${p.stderr.toString()}`;
    if (p.exitedDueToTimeout) {
        const seconds = Math.round(options.timeoutMs / 1000);
        return {
            code: DEADLINE_EXIT,
            stdout,
            out: `${out}\n✖ ${cmd.join(" ").slice(0, 140)} passed its ${seconds} s deadline and was stopped\n`,
        };
    }

    return { code: p.exitCode ?? 1, stdout, out };
}

function capture(cmd: string[], cwd?: string): string {
    // A rev-parse or a `gh repo view`: a minute is generous.
    const p = launch(cmd, { cwd, timeoutMs: 60_000 });
    return p.code === 0 ? p.stdout.trim() : "";
}

/**
 * `--run` names the run folder; the path of its run.json is accepted too. A folder that does not exist, or a path to
 * any other file, is an error: the fallbacks in `loadRun` would quietly answer for the current checkout's repository
 * (2026-10-14: `--run <dir>/run.json` made round-ready report GenesisTools #94, a closed PR, for GenesisPlayground #94).
 */
export function runPaths(given: string): { runDir: string; cardPath: string } {
    const path = resolve(given);
    if (basename(path) === "run.json") {
        if (!existsSync(path)) {
            throw new Error(`no run card at ${path}`);
        }

        return { runDir: dirname(path), cardPath: path };
    }

    if (!existsSync(path) || !statSync(path).isDirectory()) {
        throw new Error(`run dir ${path} is not a folder: pass the folder that holds run.json`);
    }

    return { runDir: path, cardPath: join(path, "run.json") };
}

/** The newest run folders under `root` (`<project>/<session>/<name>/run.json`), this session's first. */
export function newestRunDirs(root = join("/tmp", "cc"), session = env.get("CLAUDE_CODE_SESSION_ID")): string[] {
    if (!existsSync(root)) {
        return [];
    }

    return [...new Bun.Glob("*/*/*/run.json").scanSync({ cwd: root, onlyFiles: true })]
        .map((card) => ({ dir: join(root, dirname(card)), mine: session ? card.split("/")[1] === session : false }))
        .map((entry) => ({ ...entry, at: statSync(join(entry.dir, "run.json")).mtimeMs }))
        .sort((a, b) => Number(b.mine) - Number(a.mine) || b.at - a.at)
        .slice(0, 3)
        .map((entry) => entry.dir);
}

export function loadRun(dir = flag("--run") ?? env.get("BABYSIT_RUN")): RunCard {
    if (!dir) {
        const newest = newestRunDirs();
        console.error(
            [
                "no run dir: pass --run <dir> or set BABYSIT_RUN",
                ...newest.map((runDir) => `  newest: --run ${runDir}`),
            ].join("\n")
        );
        process.exit(2);
    }

    let paths: { runDir: string; cardPath: string };
    try {
        paths = runPaths(dir);
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(2);
    }

    const { runDir, cardPath } = paths;
    if (!existsSync(cardPath)) {
        console.error(`no run.json in ${runDir}: the repo, checkout and vault come from the current checkout`);
    }

    const card: Record<string, unknown> = existsSync(cardPath)
        ? (SafeJSON.parse(readFileSync(cardPath, "utf8")) as Record<string, unknown>)
        : {};
    const text = (key: string): string | undefined =>
        typeof card[key] === "string" ? (card[key] as string) : undefined;
    const commonDir = capture(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"]);

    return {
        dir: runDir,
        repo: text("repo") ?? capture(["gh", "repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]),
        main: text("main") ?? (commonDir ? dirname(commonDir) : process.cwd()),
        vault: text("vault") ?? join(runDir, "vault"),
        judge: text("judge") ?? "Claude",
        post: typeof card.post === "boolean" ? card.post : "ask",
        worktrees: text("worktrees") ?? join(runDir, "worktrees"),
        verify: Array.isArray(card.verify) && card.verify.every(isVerifyEntry) ? card.verify : undefined,
    };
}

function isVerifyEntry(entry: unknown): entry is string | string[] {
    return (
        typeof entry === "string" ||
        (Array.isArray(entry) && entry.length > 0 && entry.every((word) => typeof word === "string"))
    );
}

/** `target` is the PR number, with its part when two workers share the PR (`508a`). */
export function worktreeFor(run: RunCard, target: string | number): string {
    return join(run.worktrees, `bs-${target}`);
}

/** What a round has done so far. Every step of integrate.ts reads it first, so a rerun continues and repeats nothing. */
export interface RoundRecord {
    /** The remote head that the push replaces. */
    oldHead?: string;
    /** The commit before the round's own commits: `oldHead`, or the PR's base after a restack. */
    from?: string;
    /** The judged head, the only commit this round pushes. */
    head?: string;
    pushed?: boolean;
    /** The URL of the round summary comment. */
    summary?: string;
    /** The thread ids (or refs) whose reply is posted. */
    posted: string[];
}

export interface Round {
    pr: string;
    round: number;
    /** `508-r1`, or `508a-r1` for a part: the stem of every file of the round. */
    name: string;
    wt: string;
    record: RoundRecord;
    save: () => void;
}

/** The round that `--pr <N> [--part <a>] [--round <R>] [--wt <dir>]` names, with its record. */
export function roundOf(run: RunCard): Round {
    const pr = (flag("--pr") ?? "").replace("#", "");
    const part = flag("--part") ?? "";
    const round = Number(flag("--round") ?? "1");

    if (!/^\d+$/.test(pr) || !/^[a-z]?$/.test(part) || !Number.isSafeInteger(round) || round < 1) {
        console.error("needs --pr <N> [--round <R>], and --part <letter> when two workers share the PR");
        process.exit(2);
    }

    const name = `${pr}${part}-r${round}`;
    const path = join(run.dir, "rounds", `${name}.json`);
    const stored = existsSync(path)
        ? (SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }) as RoundRecord)
        : undefined;
    // A run folder from before the record has only this marker for a posted summary.
    const marker = join(run.vault, `${name}-summary.posted`);
    const record: RoundRecord = {
        posted: [],
        ...(existsSync(marker) ? { summary: marker } : {}),
        ...stored,
    };
    return {
        pr,
        round,
        name,
        wt: resolve(flag("--wt") ?? worktreeFor(run, `${pr}${part}`)),
        record,
        save: () => {
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, `${SafeJSON.stringify(record, { strict: true, space: 2 })}\n`);
        },
    };
}

/** A reviewer's probe folder, beside the run folder: its brief names it and the approval driver accepts writes there. */
export function reviewScratch(runDir: string, pr: string | number): string {
    return join(runDir, "..", `review-${pr}`);
}
