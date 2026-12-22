#!/usr/bin/env bun
/**
 * One PR round, after the lead has judged the worker commit(s) in the PR's worktree, as one transaction that can be
 * run again: validate the reply file, test, push the judged SHA, post the replies and the summary, record.
 *
 *   bun integrate.ts --run <dir> --pr 508 --round 1 [--part a] [--wt <dir>] [--replies <json> | --no-replies]
 *                    [--sha-map old=new,…] [--range a..b] [--skip-gates] [--post | --no-post] [--phase round|final]
 *                    [--dry] [--no-push-hooks] [--restacked-from <old head>]
 *
 * Every step reads the round record (`<run>/rounds/<name>.json`) first. A head that is already on the remote is not
 * gated or pushed again, a posted summary is not rendered into a second comment, and the posting engine
 * (src/github/lib/round) reads GitHub before every reply, so no thread is answered twice.
 *
 * --restacked-from: HEAD was rebased on purpose (restack.ts, merge prep). The push is then forced with a lease on that
 * exact old head, and refused when the remote moved since; the gates check only the PR's own commits after the restack.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RoundIO } from "@app/github/lib/round/io";
import { postRound, postSummary } from "@app/github/lib/round/post";
import { parseRoundReplies, type RoundReplies } from "@app/github/lib/round/reply-file";
import { renderRoundSummary } from "@app/github/lib/round/summary";
import { SafeJSON } from "@genesiscz/utils/json";
import { isObject } from "@genesiscz/utils/object";
import { shellWord } from "@genesiscz/utils/shell/quote";
import { appendEvent } from "./ledger";
import { testFilesOf } from "./pr-scope";
import { probeAddedLines } from "./probe";
import { flag, has, launch, loadRun, type Round, type RunCard, roundOf } from "./run";
import { ensureConfigHooks, HOOKS_OFF, newExecutablesStall } from "./versions";

/** The guards `.githooks/pre-push` runs, label first. Keep this list in step with the hook. */
export const PRE_PUSH_GUARDS: string[][] = [
    ["lint:dashboard", "bun", "run", "lint:dashboard"],
    ["typecheck", "bun", "run", "typecheck", "--prefer-tsc-rs"],
    ["logging-guard", "bash", "scripts/ci/logging-guard.sh"],
    ["ai-credentials-guard", "bash", "scripts/ci/ai-credentials-guard.sh"],
    ["pid-safety-guard", "bash", "scripts/ci/pid-safety-guard.sh"],
    ["package-boundaries", "bun", "scripts/ci/check-package-boundaries.ts"],
    ["plugin-standalone", "bun", "scripts/ci/check-plugin-standalone.ts"],
    ["plugin-vendored", "bun", "scripts/gen-harness-plugin.ts", "--check"],
    ["jev-instrumentation", "bun", "scripts/ci/jev-instrumentation-guard.ts"],
    ["entrypoint-imports", "bun", "scripts/ci/entrypoint-import-guard.ts"],
];

/** A quarter of an hour stops only a command that is stuck (a typecheck and a push on a loaded Mac take minutes). */
const INTEGRATE_DEADLINE_MS = 15 * 60_000;
/** Above this many test files of the whole PR, only those of the round's own commits run. */
const MAX_TEST_FILES = 60;
/** How long a reply stays visible on a thread before it is resolved. */
const RESOLVE_AFTER_MS = 20_000;

/** The summary (once) and the thread replies of one round. A failure leaves a record the next run continues from. */
export async function postStep(options: {
    run: Pick<RunCard, "repo">;
    round: Round;
    replies: RoundReplies;
    summary: string;
    phase: "round" | "final";
    io?: RoundIO;
    log?: (line: string) => void;
}): Promise<{ failed: number }> {
    const { run, round, replies, summary, phase, io, log = console.log } = options;
    const { record } = round;

    if (record.summary) {
        log(`summary already posted (${record.summary}): skipped`);
    } else {
        const part = round.name.slice(round.pr.length).replace(/-r\d+$/, "");
        const sent = await postSummary(
            { repo: run.repo, pr: Number(round.pr), round: round.round, ...(part ? { part } : {}), body: summary },
            io
        );
        record.summary = sent.url;
        round.save();
        log(`summary: ${sent.url}${sent.posted ? "" : " (was already there)"}`);
    }

    const result = await postRound(
        { repo: run.repo, replies, phase, resolve: true, resolveAfterMs: RESOLVE_AFTER_MS },
        io
    );
    record.posted = [...new Set([...record.posted, ...result.posted, ...result.alreadyAnswered])];
    round.save();
    log(
        `replies: ${result.posted.length} posted, ${result.alreadyAnswered.length} already answered, ${result.resolved.length} resolved, ${result.leftOpen.length} left open, ${result.failed.length} failed`
    );

    for (const { where, why } of result.leftOpen) {
        log(`  LEFT OPEN ${where}: ${why}`);
    }

    for (const { threadId, error } of result.failed) {
        log(`  FAILED ${threadId}: ${error}`);
    }

    return { failed: result.failed.length };
}

/** The reply file with the sha map and the judge applied, parsed by the engine's own rules. */
function loadReplies(options: { source: string; shaMap: Array<[string, string]>; judge: string }): RoundReplies {
    let text = readFileSync(options.source, "utf8");

    for (const [from, to] of options.shaMap) {
        text = text.replaceAll(from, to);
    }

    let data: unknown;
    try {
        data = SafeJSON.parse(text, { strict: true });
    } catch (error) {
        console.error(
            `✖ ${options.source} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
        );
        process.exit(2);
    }

    // A wrong shape is left as it is: parseRoundReplies below names it.
    if (isObject(data)) {
        data.judge = options.judge;
    }

    for (const item of isObject(data) && Array.isArray(data.items) ? data.items.filter(isObject) : []) {
        if (typeof item.model === "string" && item.model.startsWith(options.judge)) {
            delete item.model;
        }

        // A reply file written before the "deferred" verdict marked a deferral with a flag.
        if ("deferred" in item) {
            if (item.deferred === true) {
                item.verdict = "deferred";
                item.reason ??= item.reply;
            }

            delete item.deferred;
        }

        // A finding from the lead's own or an independent review has no GitHub thread, and a `t1` ref on it reads as
        // a thread of a review session that has none. The summary still names it.
        if (item.reviewer === "lead" && !item.threadId) {
            delete item.ref;
        }
    }

    const parsed = parseRoundReplies(SafeJSON.stringify(data, { strict: true }));

    if (!parsed.ok) {
        console.error(`✖ ${options.source}:\n${parsed.problems.map((problem) => `  - ${problem}`).join("\n")}`);
        process.exit(2);
    }

    return parsed.replies;
}

async function main(): Promise<void> {
    const run = loadRun();
    // This repository's gates exist only in GenesisTools. Another repository's run card skips them by itself.
    const skipGates = has("--skip-gates") || run.repo !== "genesiscz/GenesisTools";
    const round = roundOf(run);
    const { pr, name, wt, record } = round;
    const restackedFrom = flag("--restacked-from");
    const phase = flag("--phase") === "round" ? "round" : "final";
    const dry = has("--dry");

    function exec(cmd: string[]): { code: number; out: string } {
        const { code, out } = launch(cmd, { cwd: wt, timeoutMs: INTEGRATE_DEADLINE_MS });
        console.log(`$ ${cmd.join(" ").slice(0, 140)} → exit ${code}`);
        return { code, out };
    }

    function must(cmd: string[], label: string): string {
        const r = exec(cmd);

        if (r.code !== 0) {
            console.log(`✖ ${label} failed:\n${r.out.split("\n").slice(-25).join("\n")}`);
            process.exit(1);
        }

        return r.out.trim();
    }

    const view = must(["gh", "pr", "view", pr, "--repo", run.repo, "--json", "headRefName,baseRefName"], "pr view");
    const { headRefName: branch, baseRefName } = SafeJSON.parse(view, { strict: true }) as {
        headRefName: string;
        baseRefName: string;
    };
    must(["git", "fetch", "-q", "origin", branch, baseRefName], "fetch");
    const remote = must(["git", "rev-parse", `origin/${branch}`], "rev-parse");
    const worktreeHead = must(["git", "rev-parse", "HEAD"], "rev-parse HEAD");
    // A round pushes only the head it first judged: the record holds it, also after others pushed on top.
    const judged = record.oldHead === undefined ? undefined : record.head;
    const alreadyPushed =
        judged !== undefined &&
        (judged === remote || exec(["git", "merge-base", "--is-ancestor", judged, remote]).code === 0);

    if (!alreadyPushed && record.pushed) {
        console.log(
            `✖ this round pushed ${judged?.slice(0, 9)}, and origin/${branch} ${remote.slice(0, 9)} no longer holds it: judge the new state in a new round`
        );
        process.exit(1);
    }

    const head = alreadyPushed ? judged : worktreeHead;
    const oldHead = alreadyPushed ? (record.oldHead as string) : remote;

    if (alreadyPushed && remote !== head) {
        console.log(
            `= origin/${branch} moved to ${remote.slice(0, 9)} after the push of ${head.slice(0, 9)}: nothing more is pushed in this round`
        );
    }

    if (alreadyPushed && worktreeHead !== head) {
        console.log(
            `= HEAD moved to ${worktreeHead.slice(0, 9)} after the push of ${head.slice(0, 9)}: it belongs to the next round and is not pushed`
        );
    } else if (restackedFrom && !alreadyPushed) {
        const from = must(["git", "rev-parse", "--verify", `${restackedFrom}^{commit}`], "rev-parse --restacked-from");

        if (from !== oldHead) {
            console.log(
                `✖ origin/${branch} is ${oldHead.slice(0, 9)}, not the restacked-from ${from.slice(0, 9)}: someone pushed`
            );
            process.exit(1);
        }
    } else if (!alreadyPushed && exec(["git", "merge-base", "--is-ancestor", oldHead, head]).code !== 0) {
        console.log(
            `✖ HEAD ${head.slice(0, 9)} does not contain origin/${branch} ${oldHead.slice(0, 9)}: someone pushed; rebase first`
        );
        process.exit(1);
    }

    // A restack replays the base's commits too: the round's own commits start at the PR's base.
    const from = alreadyPushed
        ? (record.from ?? oldHead)
        : restackedFrom
          ? must(["git", "merge-base", `origin/${baseRefName}`, head], "merge-base")
          : oldHead;
    // An untracked source file is not in the commit, but the gates run in this folder and would read it.
    const untrackedSources = () =>
        must(["git", "ls-files", "-z", "--others", "--exclude-standard"], "untracked files")
            .split("\0")
            .filter((file) => /\.([cm]?[jt]sx?|jsonc?|css|sh)$/.test(file))
            .map((file) => `?? ${file}`);
    const dirty = () =>
        [must(["git", "status", "--short", "--untracked-files=no"], "status"), ...untrackedSources()]
            .filter(Boolean)
            .join("\n");
    const changes = dirty();

    if (changes) {
        console.log(`✖ worktree has uncommitted changes:\n${changes}`);
        process.exit(1);
    }

    // Everything the posting needs is read and checked before anything leaves the machine.
    const outDir = dry ? mkdtempSync(join(tmpdir(), `babysit-integrate-dry-${name}-`)) : run.vault;
    mkdirSync(outDir, { recursive: true });
    let replies: RoundReplies | undefined;
    let summary = "";

    if (!has("--no-replies")) {
        const inWorktree = join(wt, ".claude/work/babysit", `${name}-replies.json`);
        const inVault = join(run.vault, `${name}-replies.json`);
        const source = flag("--replies") ?? (existsSync(inWorktree) ? inWorktree : inVault);

        if (!existsSync(source)) {
            console.error(
                `✖ no reply file at ${source}: pass --replies <json>, or --no-replies to push without posting`
            );
            process.exit(1);
        }

        const shaMap = (flag("--sha-map") ?? "")
            .split(",")
            .filter(Boolean)
            .map((pair): [string, string] => {
                const [, a, b] = /^([0-9a-f]{7,40})=([0-9a-f]{7,40})$/.exec(pair.trim()) ?? [];

                if (!a || !b) {
                    console.error(`✖ --sha-map takes <old sha>=<new sha>, not "${pair}"`);
                    process.exit(2);
                }

                return [a, b];
            });
        replies = loadReplies({ source, shaMap, judge: run.judge });

        if (replies.pr !== Number(pr) || replies.round !== round.round) {
            console.error(
                `✖ ${source} is for PR #${replies.pr} round ${replies.round}, not #${pr} round ${round.round}`
            );
            process.exit(2);
        }

        // Named from the PR and round, never from the worker's file name, so the summary cannot overwrite it.
        writeFileSync(join(outDir, `${name}-replies.json`), `${SafeJSON.stringify(replies, null, 2)}\n`);
        const range = flag("--range") ?? `${from}..${head}`;
        const commits = must(
            ["git", "log", "--first-parent", "--no-merges", "--reverse", "--format=%H%x09%s", range],
            "log"
        )
            .split("\n")
            .filter(Boolean)
            .map((line) => {
                const [sha, subject = ""] = line.split("\t");
                return { sha, subject };
            });
        summary = renderRoundSummary({ replies, repo: run.repo, commits, now: new Date() });
        writeFileSync(join(outDir, `${name}-summary.md`), summary);
    }

    if (!alreadyPushed && oldHead !== head) {
        // --no-push-hooks counts only while new executables really stall (versions.ts).
        const stalled = has("--no-push-hooks") && !skipGates && (await newExecutablesStall());

        if (has("--no-push-hooks") && !stalled) {
            console.log("= --no-push-hooks ignored: new executables start normally, so the push hooks run");
        }

        if (skipGates) {
            // The personal-data probe runs for every repository and blocks only a hit in a line this push adds.
            if (!probeAddedLines({ wt, from, to: head })) {
                process.exit(1);
            }
        } else {
            gates({ must, wt, main: run.main, baseRefName, from, head, stalled });

            if (must(["git", "rev-parse", "HEAD"], "rev-parse HEAD") !== head || dirty()) {
                console.log(`✖ the worktree moved while the gates ran: nothing pushed; run again`);
                process.exit(1);
            }
        }

        if (dry) {
            console.log("dry: push skipped");
        } else {
            Object.assign(record, { oldHead, from, head, pushed: false });
            round.save();
            console.log(`hooks: ${ensureConfigHooks(run.main)}`);
            // HTTPS with the gh credential helper: an SSH connection dies while a push hook runs for minutes. The
            // judged SHA is pushed, never HEAD: a worker steered into its next round may commit meanwhile.
            must(
                [
                    "git",
                    ...(stalled ? HOOKS_OFF : []),
                    "-c",
                    `remote.origin.pushurl=https://github.com/${run.repo}.git`,
                    "-c",
                    "credential.helper=",
                    "-c",
                    "credential.helper=!gh auth git-credential",
                    "push",
                    ...(restackedFrom ? [`--force-with-lease=refs/heads/${branch}:${oldHead}`] : []),
                    "origin",
                    `${head}:refs/heads/${branch}`,
                ],
                "push"
            );
            record.pushed = true;
            round.save();
            const pushed = `${oldHead.slice(0, 9)}${restackedFrom ? "..." : ".."}${head.slice(0, 9)}`;
            console.log(`✔ pushed ${branch} ${pushed}${restackedFrom ? " (forced, restack)" : ""}`);
            appendEvent(run.dir, {
                kind: "push",
                pr: Number(pr),
                round: round.round,
                meta: {
                    branch,
                    range: pushed,
                    ...(restackedFrom ? { forced: `lease on ${oldHead.slice(0, 9)}` } : {}),
                },
            });
        }
    } else {
        console.log(alreadyPushed ? "the judged head is already on the remote" : "no new commits: nothing to push");
    }

    if (!replies) {
        return;
    }

    if (dry) {
        console.log(`dry: preview in ${outDir}, vault untouched, nothing posted`);
        return;
    }

    if (has("--no-post") || !(run.post === true || has("--post"))) {
        console.log(`held (posting not authorized or disabled): ${join(outDir, `${name}-summary.md`)}`);
        return;
    }

    const { failed } = await postStep({ run, round, replies, summary, phase });
    appendEvent(run.dir, {
        kind: "post",
        pr: Number(pr),
        round: round.round,
        text: summary,
        meta: { replies: join(outDir, `${name}-replies.json`), failed, summary: record.summary },
    });
    console.log(
        failed === 0
            ? `✔ #${pr} round ${round.round} posted`
            : `⚠ #${pr} round ${round.round} posting incomplete: run again`
    );
    process.exitCode = failed === 0 ? 0 : 1;
}

/** The gates run no Swift: name the Swift test files, and the command that runs each package's suite. */
function reportSwiftTests(files: string[], wt: string): void {
    if (files.length === 0) {
        return;
    }

    const packages = new Set<string>();
    console.log(`gates: ${files.length} Swift test file(s) NOT run here:`);

    for (const file of files) {
        console.log(`  ${file}`);
        let dir = dirname(file);

        while (dir !== "." && !existsSync(join(wt, dir, "Package.swift"))) {
            dir = dirname(dir);
        }

        packages.add(dir);
    }

    for (const dir of packages) {
        const slot = shellWord(join(import.meta.dir, "swift-slot.ts"));
        console.log(`  run in ${shellWord(wt)}: bun ${slot} -- swift test --package-path ${shellWord(dir)}`);
    }
}

/** The tests of the PR's files; this repository's guards only when the push hook will not run them. */
function gates(options: {
    must: (cmd: string[], label: string) => string;
    wt: string;
    /** The main checkout: its binaries have started before, so they start also while new ones stall. */
    main: string;
    baseRefName: string;
    from: string;
    head: string;
    stalled: boolean;
}): void {
    const { must, wt, main, baseRefName, from, head, stalled } = options;
    const names = (range: string) =>
        must(["git", "diff", "--name-only", "-z", "--diff-filter=d", range], "changed files")
            .split("\0")
            .filter(Boolean);
    // bun test cannot run a Swift file: it reads the path as a name filter and fails when nothing matches.
    const swift = (file: string) => file.endsWith(".swift");
    const all = testFilesOf(names(`origin/${baseRefName}...${head}`), wt);
    let tests = all.filter((file) => !swift(file));

    if (tests.length > MAX_TEST_FILES) {
        console.log(`gates: ${tests.length} test files in the PR; running only those of the round's commits`);
        tests = testFilesOf(names(`${from}..${head}`), wt).filter((file) => !swift(file));
    }

    reportSwiftTests(all.filter(swift), wt);

    const commits = must(["bun", "scripts/git/check-commits.ts", `${from}..${head}`], "check-commits");

    if (!/0 with a subject to fix/.test(commits)) {
        console.log(`✖ check-commits:\n${commits}`);
        process.exit(1);
    }

    if (tests.length > 0) {
        must(["bun", "scripts/test.ts", ...tests], "tests");
    }

    // The push hook runs these; without it (a stalled Mac) they run here.
    if (stalled) {
        const changed = names(`${from}..${head}`).filter((file) => /\.(ts|tsx|js|jsx|json)$/.test(file));

        if (changed.length > 0) {
            must([join(main, "node_modules/.bin/biome"), "check", "--no-errors-on-unmatched", ...changed], "biome");
        }

        must(["bun", "scripts/ci/lint-rules.ts", "--no-rosters", "--changed", from], "lint-rules");

        for (const [label, ...cmd] of PRE_PUSH_GUARDS) {
            must(cmd, label);
        }

        must(["bash", "scripts/ci/placeholder-check.sh"], "placeholder-check");
    }
}

if (import.meta.main) {
    await main();
}
