// Safe PR merge command — retargets stack dependents before optional branch delete.

import { resolveMergeMethod, type SafeMergeResult, safeMergePull } from "@app/github/lib/merge";
import { describeSquashMessage } from "@app/github/lib/squash-message";
import { detectRepoFromGit, parseGitHubUrl } from "@genesiscz/utils/github/url-parser";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import chalk from "chalk";
import { Command } from "commander";

export interface MergeCommandOptions {
    repo?: string;
    merge?: boolean;
    rebase?: boolean;
    squash?: boolean;
    /** True fast-forward of base → head SHA (preserves commits; no merge API). */
    ffOnly?: boolean;
    /** Alias for ffOnly. */
    ff?: boolean;
    /**
     * Commander's value for `--no-restack`: false when it is passed. With --rebase it calls GitHub merge_method=rebase
     * (rewrites SHAs) instead of the local restack + FF. Until 2026-10-13 the command read `noRestack`, which
     * commander never sets, so the flag did nothing.
     */
    restack?: boolean;
    /** With --rebase: also rebase and force-push each direct child right away. */
    restackChildren?: boolean;
    allowStalePage?: boolean;
    deleteBranch?: boolean;
    deleteRemote?: boolean;
    subject?: string;
    body?: string;
    /** Resolve the PR and show the squash message, then stop before any write. */
    dryRun?: boolean;
    format?: "text" | "json";
    verbose?: boolean;
}

function formatTextSummary(result: SafeMergeResult): string {
    const lines: string[] = [];
    lines.push("");

    if (result.dryRun) {
        lines.push(
            chalk.yellow(
                `○ DRY RUN ${result.owner}/${result.repo}#${result.number} (${result.method}) — nothing merged`
            )
        );
    } else {
        lines.push(chalk.green(`✔ MERGED ${result.owner}/${result.repo}#${result.number} (${result.method})`));
    }

    lines.push(`  title:  ${result.title}`);
    lines.push(`  head:   ${result.headRef}`);
    lines.push(`  base:   ${result.baseRef}`);
    lines.push(`  sha:    ${result.mergeSha || "(n/a)"}`);

    if (result.squashMessage) {
        for (const line of describeSquashMessage(result.squashMessage)) {
            lines.push(`  ${line}`);
        }
    }

    if (result.dryRun) {
        lines.push(`  dependents found: ${result.dependentsFound.length}`);
        return lines.join("\n");
    }

    if (result.rebaseMode) {
        lines.push(`  rebase: ${result.rebaseMode}`);
    }

    if (result.headRestack?.rebased) {
        lines.push(`  head restack: rebased → ${result.headRestack.headSha.slice(0, 7)}`);
    }

    if (result.retargeted.length === 0) {
        lines.push("  dependents: none");
    } else {
        lines.push(`  dependents retargeted (${result.retargeted.length}):`);
        for (const dep of result.retargeted) {
            const mark = dep.ok ? chalk.green("✔") : chalk.red("✘");
            lines.push(`    ${mark} #${dep.number} base ${dep.fromBase} → ${dep.toBase} (${dep.state})`);
        }
    }

    if (result.dependentsRestacked.length > 0) {
        lines.push(`  dependents restacked (${result.dependentsRestacked.length}):`);
        for (const dep of result.dependentsRestacked) {
            const mark = dep.ok ? chalk.green("✔") : chalk.red("✘");
            const detail = dep.ok
                ? dep.rebased
                    ? `rebased → ${dep.headSha?.slice(0, 7) ?? "?"}`
                    : "already linear"
                : (dep.error?.split("\n")[0] ?? "failed");
            lines.push(`    ${mark} #${dep.number} ${dep.headRef}: ${detail}`);
        }
    }

    if (result.branchDeleted) {
        lines.push(chalk.green(`  branch: deleted origin/${result.headRef}`));
    } else if (result.branchDeleteError) {
        lines.push(chalk.yellow(`  branch: not deleted — ${result.branchDeleteError}`));
    } else {
        lines.push(`  branch: kept origin/${result.headRef}`);
    }

    if (result.remainingWork.length > 0) {
        lines.push(chalk.yellow("  remaining work (parent already merged):"));
        for (const line of result.remainingWork) {
            lines.push(`    ${line}`);
        }
    }

    return lines.join("\n");
}

/**
 * Main merge command handler. All progress goes to stdout via out.println.
 */
export async function mergeCommand(input: string, options: MergeCommandOptions): Promise<void> {
    const method = resolveMergeMethod({
        merge: options.merge,
        rebase: options.rebase,
        squash: options.squash,
        ffOnly: options.ffOnly,
        ff: options.ff,
    });

    const deleteBranch = Boolean(options.deleteBranch || options.deleteRemote);
    const defaultRepo = options.repo || (await detectRepoFromGit()) || undefined;
    const parsed = parseGitHubUrl(input, defaultRepo);

    if (!parsed) {
        out.println(chalk.red("Invalid input. Provide a PR number, owner/repo#N, or full PR URL."));
        process.exitCode = 1;
        return;
    }

    const { owner, repo, number } = parsed;
    const { log } = logger.scoped("github:merge");

    const dryRun = Boolean(options.dryRun);
    const jsonMode = options.format === "json";
    log.info(
        {
            owner,
            repo,
            number,
            method,
            deleteBranch,
            dryRun,
            noRestack: options.restack === false,
            restackChildren: Boolean(options.restackChildren),
        },
        "safe merge start"
    );
    // In JSON mode stdout carries only the result object; progress goes to the logger (stderr + file).
    const progress = jsonMode
        ? (message: string) => log.info(message)
        : (message: string) => {
              out.println(message);
              log.debug(message);
          };
    progress(
        chalk.bold(
            `Safe merge ${owner}/${repo}#${number} (${method}${deleteBranch ? ", delete-branch after retarget" : ""}${
                dryRun ? ", dry run" : ""
            })`
        )
    );

    const result = await safeMergePull({
        owner,
        repo,
        number,
        method,
        deleteBranch,
        noRestack: options.restack === false,
        restackChildren: Boolean(options.restackChildren),
        allowStalePage: Boolean(options.allowStalePage),
        commitTitle: options.subject,
        commitMessage: options.body,
        dryRun,
        log: progress,
    });

    log.info(
        {
            number: result.number,
            mergeSha: result.mergeSha,
            dryRun: Boolean(result.dryRun),
            rebaseMode: result.rebaseMode,
            squashTitleGenerated: result.squashMessage?.titleGenerated,
            squashBodyGenerated: result.squashMessage?.bodyGenerated,
            headRestacked: Boolean(result.headRestack?.rebased),
            dependentsRetargeted: result.retargeted.length,
            dependentsRestacked: result.dependentsRestacked.length,
            branchDeleted: result.branchDeleted,
            remainingWork: result.remainingWork.length,
        },
        "merge completed"
    );

    if (result.remainingWork.length > 0) {
        process.exitCode = 1;
    }

    if (options.format === "json") {
        out.println(
            SafeJSON.stringify(
                {
                    owner: result.owner,
                    repo: result.repo,
                    number: result.number,
                    title: result.title,
                    method: result.method,
                    headRef: result.headRef,
                    baseRef: result.baseRef,
                    mergeSha: result.mergeSha,
                    dryRun: Boolean(result.dryRun),
                    rebaseMode: result.rebaseMode ?? null,
                    squashMessage: result.squashMessage ?? null,
                    headRestack: result.headRestack ?? null,
                    dependentsFound: result.dependentsFound,
                    dependents: result.retargeted,
                    dependentsRestacked: result.dependentsRestacked,
                    branchDeleted: result.branchDeleted,
                    branchDeleteError: result.branchDeleteError ?? null,
                    remainingWork: result.remainingWork,
                },
                null,
                2
            )
        );
        return;
    }

    out.println(formatTextSummary(result));
}

/**
 * Create merge command.
 */
export function createMergeCommand(): Command {
    const cmd = new Command("merge")
        .description(
            "Merge a PR safely for stacks: retarget dependent PRs onto the merged base before optionally deleting the head branch (avoids GitHub CLI auto-close bug cli/cli#1168)"
        )
        .argument("<input>", "PR number, owner/repo#N, or full PR URL")
        .option("-r, --repo <owner/repo>", "Repository (auto-detected from URL or git remote)")
        .option("--merge", "Create a merge commit")
        .option(
            "--rebase",
            "Stack-safe rebase: restack head onto base if needed, force-with-lease, FF base (preserves SHAs), retarget dependents; their branches stay untouched. Refuses a branch that holds merge commits"
        )
        .option("--squash", "Squash and merge")
        .option(
            "--ff-only",
            "True fast-forward: move base ref to head SHA (preserves commits; fails if not FF-able). Auto-retargets stack dependents like other methods."
        )
        .option("--ff", "Alias for --ff-only")
        .option("--allow-stale-page", "Allow a fast-forward even if the PR page would show already-landed commits")
        .option(
            "--no-restack",
            "With --rebase only: use GitHub merge_method=rebase (rewrites SHAs; breaks cascading child PRs)"
        )
        .option(
            "--restack-children",
            "With --rebase only: also rebase and force-push each direct child onto the new base now (pushes branches outside this merge)"
        )
        .option(
            "--delete-branch",
            "After retargeting dependents, delete the remote head branch (never passes delete to the merge API)"
        )
        .option("--delete-remote", "Alias for --delete-branch")
        .option(
            "--subject <title>",
            "Commit title (merge/squash commit_title; ignored for --ff-only). --squash defaults to the PR title plus (#N)"
        )
        .option(
            "--body <text>",
            "Commit message body (merge/squash commit_message; ignored for --ff-only). --squash defaults to one '* <subject>' bullet per PR commit"
        )
        .option("--dry-run", "Resolve the PR, print the squash message and dependents, then stop before any write")
        .option("-f, --format <format>", "Output format: text|json", "text")
        .option("-v, --verbose", "Verbose logging (reserved)")
        .action(async (input: string, opts: MergeCommandOptions) => {
            try {
                await mergeCommand(input, opts);
            } catch (error) {
                logger.error({ error }, "Merge command failed");
                // Progress already went to stdout; final error also on stdout so
                // agent/CI logs capture the full story in one stream.
                out.println(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
                process.exitCode = 1;
            }
        });

    return cmd;
}
