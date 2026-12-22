#!/usr/bin/env bun
/**
 * The landing recipe (references/landing.md) as one command, for a PR whose landing the user approved and whose gates the
 * lead checked: squash the top `#<N> followup` commits into one, prove the tree identical, check the subjects, then
 * with --merge run the personal-data probe, push with a lease, wait for GitHub to see the new head and merge with
 * `tools github merge --rebase`. Every git call is an argument array: a hand-typed `--force-with-lease=$B:c1a…`
 * in zsh read `:c` as a modifier and pushed without the lease (2026-10-14, #502).
 *
 *   bun land.ts --run <dir> --pr <N> [--wt <dir>] [--merge] [--no-push-hooks] [--max-commits <n>] [--head <sha>]
 *               [--squash] [--allow-unified-behind] [--ack <id>]... [--ci-seen "<what ran>"]
 *
 * --merge refuses while the CI of the PR's head is not green or something blocks the merge (review-state.ts,
 * `mergeBlockers`): a request for changes, an open thread that declares critical, high, major or security, a person
 * who waits for an answer. --ack takes the id of a review or a PR comment that was read and settled. --ci-seen is the
 * way out for a head on which no CI ran (a stacked PR), and for green jobs that hold a failed step: say what ran
 * instead, or why that failure is not the PR's. Red or pending CI has no way out.
 *
 * --head: start from a prepared regroup (thematic commits made by hand, step 0 of the recipe) instead of the PR's
 * remote head. Its tree must equal the remote head's tree, and the push lease is still the remote head. Without it
 * the script checked out origin/<branch> and threw a regroup away (2026-10-15, #499). --squash merges with
 * `tools github merge --squash` instead of `--rebase`, for a PR the user asked to squash.
 *
 * Without --merge it only prepares and prints the squash in the worktree (detached, nothing pushed). Either way it
 * moves the worktree's HEAD, so never run it on a worktree a worker is still using (2026-10-14: a dry run landed a
 * squash commit under a worker that was restoring its head).
 */
import { execTool } from "@genesiscz/utils/cli";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { appendEvent } from "./ledger";
import { probeAddedLines } from "./probe";
import {
    ciOf,
    type Gh,
    ghUntil,
    hiddenFailures,
    mergeBlockers,
    readPr,
    readRecentReviewers,
    reviewersOf,
} from "./review-state";
import { flag, flagValues, has, loadRun, worktreeFor } from "./run";
import { behindReport, behindUnified, lacksChanges } from "./unified-behind";
import { ensureConfigHooks, HOOKS_OFF, newExecutablesStall, prepGit } from "./versions";

export function recordLandingPush(options: {
    run: string;
    pr: number;
    branch: string;
    oldHead: string;
    newHead: string;
    result: { code: number; out: string };
}): void {
    if (options.result.code !== 0) {
        throw new Error("push failed: " + options.result.out);
    }

    appendEvent(options.run, {
        kind: "push",
        pr: options.pr,
        text: "Landing push to " + options.branch,
        meta: { branch: options.branch, from: options.oldHead, to: options.newHead, source: "land.ts" },
    });
}

/** Why this PR may not merge now, the head those answers are for, and what the reviewers did with it. */
export async function mergeGate(options: {
    repo: string;
    pr: number;
    gh: Gh;
    acknowledged?: ReadonlySet<string>;
    ciSeen?: string;
}): Promise<{ head: string; refusals: string[]; reviewers: string }> {
    const { repo, pr, gh, acknowledged, ciSeen } = options;
    const [state, recent] = await Promise.all([readPr({ repo, pr, gh }), readRecentReviewers({ repo, gh })]);
    const reviewers = reviewersOf(state, recent);
    const ci = ciOf(state, reviewers);
    const excusable = ci === "NONE" || ci === "HIDDEN_FAILURE";
    const green = ci === "SUCCESS" || (excusable && ciSeen);
    const failed = hiddenFailures(state);
    const detail = failed.length > 0 ? `: a step failed in the green job ${failed.join("; ")}` : "";
    return {
        head: state.head,
        refusals: [
            ...(green
                ? []
                : [`the CI of the head is ${ci}${detail}${excusable ? " (--ci-seen says what ran instead)" : ""}`]),
            ...mergeBlockers(state, reviewers, acknowledged),
        ],
        reviewers: reviewers.map(({ login, text }) => `${login} ${text}`).join("; ") || "no reviewer",
    };
}

async function main(): Promise<void> {
    const run = loadRun();
    const genesisTools = run.repo === "genesiscz/GenesisTools";
    const pr = Number(flag("--pr"));

    if (!Number.isInteger(pr) || pr <= 0) {
        console.error("usage: land.ts --run <dir> --pr <N> [--wt <dir>] [--merge] [--no-push-hooks]");
        process.exit(2);
    }

    const wt = flag("--wt") ?? worktreeFor(run, pr);
    const git = prepGit(wt);
    const main = prepGit(run.main);

    function must(result: { code: number; out: string }, what: string): string {
        if (result.code !== 0) {
            console.error(`✖ ${what}: ${result.out.trim().slice(0, 400)}`);
            process.exit(1);
        }

        return result.out.trim();
    }

    let githubDeadline = Date.now() + 30_000;
    function spawnIn(cwd: string, cmd: string[]): { code: number; out: string; timedOut: boolean } {
        const github = cmd[0] === "gh";
        if (github && Date.now() >= githubDeadline) {
            return { code: 124, out: "GitHub read deadline expired; not merging", timedOut: true };
        }
        const p = Bun.spawnSync(cmd, {
            cwd,
            stdout: "pipe",
            stderr: "pipe",
            env: env.getProcessEnv(),
            timeout: github ? Math.max(1, githubDeadline - Date.now()) : 600_000,
            killSignal: "SIGKILL",
        });
        const timedOut = github && (Date.now() >= githubDeadline || p.signalCode === "SIGKILL");
        return {
            code: timedOut ? 124 : (p.exitCode ?? 1),
            out: timedOut
                ? "GitHub read deadline expired; not merging"
                : `${p.stdout.toString()}${p.stderr.toString()}`,
            timedOut,
        };
    }

    const dirty = must(git(["status", "--porcelain", "--untracked-files=no"]), "worktree status");
    if (dirty) {
        console.error(
            `✖ worktree has uncommitted tracked or staged changes; leaving HEAD and index untouched:\n${dirty}`
        );
        process.exit(1);
    }

    const view = must(
        spawnIn(run.main, [
            "gh",
            "pr",
            "view",
            String(pr),
            "--json",
            "headRefName,baseRefName,state",
            "--repo",
            run.repo,
        ]),
        "gh pr view"
    );
    const {
        headRefName: branch,
        baseRefName: base,
        state,
    } = SafeJSON.parse(view, { strict: true }) as {
        headRefName: string;
        baseRefName: string;
        state: string;
    };

    if (state !== "OPEN") {
        console.error(`✖ #${pr} is ${state}`);
        process.exit(1);
    }

    const ciSeen = flag("--ci-seen");
    const gate = has("--merge")
        ? await mergeGate({
              repo: run.repo,
              pr,
              gh: ghUntil(Date.now() + 60_000),
              acknowledged: new Set(flagValues("--ack")),
              ciSeen,
          })
        : undefined;

    if (gate) {
        console.log(`reviewers: ${gate.reviewers}`);
    }

    if (gate && gate.refusals.length > 0) {
        console.error(`✖ #${pr} does not merge yet:\n${gate.refusals.map((line) => `  - ${line}`).join("\n")}`);
        process.exit(1);
    }

    must(git(["fetch", "-q", "origin", base, branch]), "fetch");
    const prepared = flag("--head");
    const oldHead = must(git(["rev-parse", `origin/${branch}`]), "rev-parse");
    const tree = must(git(["rev-parse", `origin/${branch}^{tree}`]), "tree");

    if (gate && gate.head !== oldHead) {
        console.error(
            `✖ the reviews and the CI are of ${gate.head.slice(0, 9)}, but origin/${branch} is ${oldHead.slice(0, 9)}`
        );
        process.exit(1);
    }

    // After the gate's check: a refusal leaves the worktree where it was.
    must(git(["checkout", "-q", "--detach", prepared ?? `origin/${branch}`]), "checkout");

    if (prepared && must(git(["rev-parse", "HEAD^{tree}"]), "tree") !== tree) {
        console.error(`✖ --head ${prepared} has another tree than origin/${branch}; a regroup must keep the tree`);
        process.exit(1);
    }

    // The review commits are the contiguous `#N followup` commits on top of the feature commits.
    const marker = new RegExp(`#${pr} followup\\b`);
    const commits = must(git(["log", "--format=%H%x09%s", `origin/${base}..HEAD`]), "log")
        .split("\n")
        .filter(Boolean)
        .map((line) => ({ sha: line.slice(0, 40), subject: line.slice(41) }));
    const review = commits
        .slice(
            0,
            Math.max(
                0,
                commits.findIndex((c) => !marker.test(c.subject))
            )
        )
        .reverse();
    const reviewAll = review.length === 0 && commits.length > 0 && commits.every((c) => marker.test(c.subject));

    if (reviewAll) {
        console.error(`✖ every commit of #${pr} is a followup: no feature commit to squash onto`);
        process.exit(1);
    }

    if (review.length >= 2) {
        const scopes = [...new Set(review.flatMap((c) => /^\w+\(([^)]+)\)/.exec(c.subject)?.[1].split(/,\s*/) ?? []))];
        const message = [
            `fix(${scopes.join(", ")}): #${pr} followup - address PR review (${review.length} commits)`,
            "",
            ...review.map((c) => `- ${c.sha.slice(0, 9)} ${c.subject}`),
            "",
        ].join("\n");

        const stalled = await newExecutablesStall();
        if (stalled) {
            console.log("squash commit hooks disabled: new executables stall");
        } else {
            console.log(`hooks: ${ensureConfigHooks(wt)}`);
        }

        must(git(["reset", "-q", "--soft", `${review[0].sha}~1`]), "reset --soft");
        const commit = ["commit", "-q", "-m", message];
        must(stalled ? git(commit) : spawnIn(wt, ["git", ...commit]), "commit");

        if (must(git(["rev-parse", "HEAD^{tree}"]), "tree") !== tree) {
            console.error("✖ the squash changed the tree; nothing pushed");
            process.exit(1);
        }

        console.log(
            `✔ squashed ${review.length} review commits into ${must(git(["rev-parse", "--short", "HEAD"]), "")}`
        );
    } else {
        console.log(`= ${review.length} review commit(s): nothing to squash`);
    }

    if (genesisTools) {
        must(spawnIn(wt, ["bun", "scripts/git/check-commits.ts", `origin/${base}..HEAD`]), "check-commits");
    } else {
        const commands = (run.verify ?? []).filter((entry) => Array.isArray(entry));

        if (commands.length === 0 && (run.verify ?? []).length > 0) {
            console.error(
                '✖ run.json `verify` holds only text, which is for the worker brief: give each check land.ts must run as an argument list, e.g. ["bun", "test"]'
            );
            process.exit(1);
        }

        for (const command of commands) {
            must(spawnIn(wt, command), `run-card verify ${command.join(" ")}`);
        }
    }

    // Optional, only when a commit limit was asked for this PR (--max-commits <n>): there is no default limit. Regroup a
    // longer history into thematic commits with the same final tree first; this script never invents groups.
    const maxCommits = flag("--max-commits");

    if (maxCommits !== undefined) {
        const count = Number(must(git(["rev-list", "--count", `origin/${base}..HEAD`]), "count"));

        if (count > Number(maxCommits)) {
            console.error(`✖ #${pr} has ${count} commits after the review squash; --max-commits is ${maxCommits}.`);
            process.exit(1);
        }
    }

    const newHead = must(git(["rev-parse", "HEAD"]), "rev-parse");
    if (!genesisTools && newHead !== oldHead && !probeAddedLines({ wt, from: oldHead, to: newHead })) {
        process.exit(1);
    }

    // A PR does not land while the integration branch lacks one of its commits (2026-11-10: 55 review fixes landed on
    // master and never reached unified). The remote head is checked: its commits are the ones a round pushed.
    const integration = main(["rev-parse", "--abbrev-ref", "HEAD"]).out.trim();
    if (integration.endsWith("-unified") && !has("--allow-unified-behind")) {
        const behind = behindUnified({ cwd: run.main, branch: integration, refs: [oldHead] });
        if (lacksChanges(behind)) {
            console.error(behindReport(integration, behind).join("\n"));
            console.error("Then run this again. --allow-unified-behind lands anyway (say why in the round summary).");
            process.exit(1);
        }
    }

    if (!has("--merge")) {
        console.log(
            `dry: #${pr} would push ${newHead.slice(0, 9)} over ${oldHead.slice(0, 9)} and merge with ${has("--squash") ? "--squash" : "--rebase"}`
        );
        process.exit(0);
    }

    if (newHead !== oldHead) {
        if (genesisTools) {
            must(spawnIn(wt, ["bash", "scripts/ci/placeholder-check.sh"]), "placeholder-check");
        }
        console.log(`hooks: ${ensureConfigHooks(run.main)}`);
        const stalled = has("--no-push-hooks") && (await newExecutablesStall());

        if (has("--no-push-hooks") && !stalled) {
            console.log("= --no-push-hooks ignored: new executables start normally, so the push hooks run");
        }

        const hooks = stalled ? HOOKS_OFF : [];
        const push = spawnIn(wt, [
            "git",
            ...hooks,
            "push",
            "-q",
            `--force-with-lease=refs/heads/${branch}:${oldHead}`,
            "origin",
            `${newHead}:refs/heads/${branch}`,
        ]);
        must(push, "push");
        recordLandingPush({ run: run.dir, pr, branch, oldHead, newHead, result: push });
        console.log(`✔ pushed ${branch} ${oldHead.slice(0, 9)}..${newHead.slice(0, 9)}`);
    }

    // `tools github merge` compares against the local remote ref and against what GitHub reports.
    must(main(["fetch", "-q", "origin", base, branch]), "fetch in the main checkout");
    const deadline = Date.now() + 120_000;
    githubDeadline = deadline;

    while (true) {
        const head = spawnIn(run.main, [
            "gh",
            "pr",
            "view",
            String(pr),
            "--json",
            "headRefOid",
            "--jq",
            ".headRefOid",
            "--repo",
            run.repo,
        ]);

        if (head.timedOut || Date.now() >= deadline) {
            console.error(`✖ GitHub still reports ${head.out.trim().slice(0, 9)} for #${pr} after 120 s; not merging`);
            process.exit(1);
        }

        must(head, "GitHub head read");
        if (head.out.trim() === newHead) {
            break;
        }

        await Bun.sleep(Math.min(5_000, Math.max(0, deadline - Date.now())));
    }

    const method = has("--squash") ? "--squash" : "--rebase";
    const merged = await execTool(["github", "merge", method, String(pr), "--repo", run.repo], {
        cwd: run.main,
        timeout: 600_000,
    });
    console.log(merged.stdout.trim().split("\n").slice(-8).join("\n"));

    if (!merged.success) {
        console.error(`✖ merge failed: ${merged.stderr.trim().slice(-400)}`);
        process.exit(1);
    }

    const sha = /sha:\s+([0-9a-f]{40})/.exec(merged.stdout)?.[1];
    appendEvent(run.dir, {
        kind: "note",
        pr,
        text: `Merged into ${base} ${sha?.slice(0, 9) ?? "(sha not printed)"} by land.ts (${review.length} review commits squashed, tree identical).${ciSeen ? ` CI of the head, in the lead's words: ${ciSeen}.` : ""}`,
    });
    console.log(`✔ #${pr} merged into ${base} ${sha?.slice(0, 9) ?? ""}`);
}

if (import.meta.main) {
    await main();
}
