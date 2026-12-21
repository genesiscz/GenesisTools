// Review command - fetch, display, reply to, and resolve PR review threads

import { batchOutcome, postRepliesAsOneReview, postReviewComment } from "@app/github/lib/review-comments";
import {
    formatPrCommentsLLM,
    formatReviewJSON,
    formatReviewLLM,
    formatReviewMarkdown,
    formatReviewTerminal,
    formatThreadExpanded,
    saveReviewMarkdown,
} from "@app/github/lib/review-output";
import { ReviewSessionManager } from "@app/github/lib/review-session";
import {
    batchReply,
    batchReplyAndResolve,
    batchResolveThreads,
    calculateReviewStats,
    fetchPRReviewThreads,
    parseThreads,
} from "@app/github/lib/review-threads";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatRelativeTime } from "@genesiscz/utils/format";
import type { ReviewCommandOptions, ReviewData, ReviewSessionData } from "@genesiscz/utils/github/types";
import { detectRepoFromGit, parseGitHubUrl } from "@genesiscz/utils/github/url-parser";
import { setGlobalVerbose } from "@genesiscz/utils/github/utils";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import { isObject } from "@genesiscz/utils/object";
import chalk from "chalk";
import { Command } from "commander";

/**
 * Main review command handler
 */
export async function reviewCommand(input: string, options: ReviewCommandOptions): Promise<void> {
    // Set global verbose for HTTP request logging
    if (options.verbose) {
        setGlobalVerbose(true);
    }

    // Parse input
    const defaultRepo = options.repo || (await detectRepoFromGit()) || undefined;
    const parsed = parseGitHubUrl(input, defaultRepo);

    if (!parsed) {
        throw new Error("Invalid input. Please provide a GitHub PR URL or number.");
    }

    const { owner, repo, number: prNumber } = parsed;

    // Validate thread-id is provided when respond or resolve operations are requested
    const resolveThreadOpt = options.resolveThread || options.resolve;
    if ((options.respond || resolveThreadOpt) && !options.threadId) {
        throw new Error(
            "--thread-id is required when using --respond or --resolve-thread\n" +
                `Usage: ${toolCommand("github review")} <pr> --respond "message" -t <thread-id>\n` +
                `       ${toolCommand("github review")} <pr> --resolve-thread -t <thread-id>`
        );
    }

    // Handle respond and/or resolve operations (supports comma-separated thread IDs)
    if ((options.respond || resolveThreadOpt) && options.threadId) {
        const threadIds = options.threadId
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        if (threadIds.length === 0) {
            throw new Error("No valid thread IDs provided. Check your --thread-id value.");
        }
        const showProgress = threadIds.length > 1;

        if (options.respond && resolveThreadOpt) {
            const result = await batchReplyAndResolve(threadIds, options.respond, {
                onProgress: showProgress
                    ? (done, total) => out.printlnErr(chalk.dim(`  [${done}/${total}]`))
                    : undefined,
            });
            if (result.replied === 0 && result.failed.length > 0) {
                throw new Error(
                    `Failed to reply to or resolve any of ${result.failed.length} thread(s): ${result.errors.join("; ")}`
                );
            }
            out.println(chalk.green(`Replied to ${result.replied}, resolved ${result.resolved} thread(s)`));
            if (result.failed.length) {
                out.error(chalk.red(`Failed: ${result.errors.join("; ")}`));
            }
        } else if (resolveThreadOpt) {
            const result = await batchResolveThreads(threadIds, {
                onProgress: showProgress
                    ? (done, total) => out.printlnErr(chalk.dim(`  [${done}/${total}]`))
                    : undefined,
            });
            if (result.resolved === 0 && result.failed.length > 0) {
                throw new Error(
                    `Failed to resolve any of ${result.failed.length} thread(s): ${result.errors.join("; ")}`
                );
            }
            out.println(chalk.green(`Resolved ${result.resolved} thread(s)`));
            if (result.failed.length) {
                out.error(chalk.red(`Failed: ${result.errors.join("; ")}`));
            }
        } else {
            const result = await batchReply(threadIds, options.respond ?? "", {
                onProgress: showProgress
                    ? (done, total) => out.printlnErr(chalk.dim(`  [${done}/${total}]`))
                    : undefined,
            });
            if (result.replied === 0 && result.failed.length > 0) {
                throw new Error(
                    `Failed to reply to any of ${result.failed.length} thread(s): ${result.errors.join("; ")}`
                );
            }
            out.println(chalk.green(`Replied to ${result.replied} thread(s)`));
            if (result.failed.length) {
                out.error(chalk.red(`Failed: ${result.errors.join("; ")}`));
            }
        }

        return;
    }

    // Fetch PR review threads
    if (!options.json) {
        out.printlnErr(chalk.dim(`Fetching PR #${prNumber} from ${owner}/${repo}...`));
    }

    const prInfo = await fetchPRReviewThreads(owner, repo, prNumber);

    // Parse threads, apply author filter, then compute stats
    const allThreads = parseThreads(prInfo.threads);
    const authorLogin = options.author?.toLowerCase();
    const authorFilteredThreads = authorLogin
        ? allThreads.filter((t) => t.author.toLowerCase() === authorLogin)
        : allThreads;
    const stats = calculateReviewStats(authorFilteredThreads);

    // Filter by resolution status if requested
    const displayThreads = options.unresolvedOnly
        ? authorFilteredThreads.filter((t) => t.status === "unresolved")
        : authorFilteredThreads;

    // Build review data
    const reviewData: ReviewData = {
        owner,
        repo,
        prNumber,
        title: prInfo.title,
        state: prInfo.state,
        headRefName: prInfo.headRefName,
        baseRefName: prInfo.baseRefName,
        threads: displayThreads,
        stats,
        prComments:
            options.prComments !== false
                ? authorLogin
                    ? prInfo.prComments?.filter((c) => c.author.toLowerCase() === authorLogin)
                    : prInfo.prComments
                : undefined,
    };

    // Handle worktree switching
    if (options.worktree && prInfo.headRefName) {
        const { handleWorktreeOption } = await import("@genesiscz/utils/git/worktree");
        await handleWorktreeOption({ worktree: options.worktree, branch: prInfo.headRefName, prNumber });
    }

    // LLM-optimized output (session-based with refs)
    if (options.llm) {
        const sessionMgr = new ReviewSessionManager();
        const recentSession = await sessionMgr.findRecentSessionForPR(owner, repo, prNumber);
        const isFirstFetch = !recentSession;
        const sessionId = options.session || sessionMgr.generateSessionId(prNumber);

        // Reindex threads with contiguous ref numbers (t1, t2, ...) for session-local refs
        const sessionThreads = displayThreads.map((thread, index) => ({
            ...thread,
            threadNumber: index + 1,
        }));
        const sessionStats = calculateReviewStats(sessionThreads);

        const sessionData: ReviewSessionData = {
            meta: {
                sessionId,
                owner,
                repo,
                prNumber,
                title: prInfo.title,
                state: prInfo.state,
                headRefName: prInfo.headRefName,
                baseRefName: prInfo.baseRefName,
                createdAt: Date.now(),
                stats: sessionStats,
                threadCount: sessionThreads.length,
            },
            threads: sessionThreads,
            prComments: reviewData.prComments,
        };

        const llmReviewData: ReviewData = {
            ...reviewData,
            threads: sessionThreads,
            stats: sessionStats,
        };

        await sessionMgr.createSession(sessionData);

        let output = formatReviewLLM(llmReviewData, sessionId);

        const prComments = reviewData.prComments ?? [];
        if (prComments.length > 0) {
            if (isFirstFetch || options.fullComments) {
                output += `\n${formatPrCommentsLLM(prComments, sessionId, { fullComments: options.fullComments, threads: reviewData.threads })}`;
            } else {
                output += `\nSummary: ${toolCommand("github review summary")} -s ${sessionId}\n`;
            }
        }

        out.println(output);
        return;
    }

    // JSON output
    if (options.json) {
        process.stdout.write(`${formatReviewJSON(reviewData)}\n`);
        return;
    }

    // Markdown output (save to file)
    if (options.md) {
        const mdContent = formatReviewMarkdown(reviewData, options.groupByFile ?? false);
        const filePath = await saveReviewMarkdown({
            content: mdContent,
            prNumber,
            save: options.save,
            repo: `${owner}-${repo}`,
            originalCwd: process.cwd(),
        });
        out.println(filePath);
        out.error(`  View: ${toolCommand("markdown-cli")} ${filePath}`);
        return;
    }

    // Terminal output (default)
    out.println(formatReviewTerminal(reviewData, options.groupByFile ?? false));
}

async function expandCommand(
    refs: string,
    options: { session?: string; repo?: string; full?: boolean }
): Promise<void> {
    const sessionMgr = new ReviewSessionManager();
    const sessionId = options.session;
    if (!sessionId) {
        throw new Error("Session ID required. Use -s <session-id>");
    }

    const sessionData = await sessionMgr.loadSession(sessionId);
    if (!sessionData) {
        throw new Error(`Session not found or expired: ${sessionId}`);
    }

    const refIds = refs
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    const resolved = sessionMgr.resolveRefIds(sessionData, refIds);

    for (const { refId, thread } of resolved) {
        if (!thread) {
            out.error(`Warning: ref ${refId} not found in session`);
            continue;
        }

        out.println(formatThreadExpanded(thread, sessionId, { full: options.full }));
    }
}

/**
 * One reply per thread, each with its own text, from a JSONL file of `{ "ref": "t3", "body": "…" }` lines, posted
 * as ONE review so the conversation tab shows one entry, not one per reply.
 */
async function respondBatchCommand(file: string, options: { session?: string }): Promise<void> {
    const sessionMgr = new ReviewSessionManager();
    if (!options.session) {
        throw new Error("Session ID required. Use -s <session-id>");
    }

    const sessionData = await sessionMgr.loadSession(options.session);
    if (!sessionData) {
        throw new Error(`Session not found or expired: ${options.session}`);
    }

    const lines = (await Bun.file(file).text()).split("\n").filter((line) => line.trim());
    const rows = lines.map((line, index) => {
        const row: unknown = SafeJSON.parse(line, { strict: true });
        if (!isObject(row) || typeof row.ref !== "string" || typeof row.body !== "string") {
            throw new Error(`${file}:${index + 1} must be {"ref": "t1", "body": "…"}`);
        }

        return { ref: row.ref, body: row.body };
    });
    const resolved = sessionMgr.resolveRefIds(
        sessionData,
        rows.map((row) => row.ref)
    );
    const missing = resolved.filter((entry) => !entry.thread).map((entry) => entry.refId);
    if (missing.length > 0) {
        throw new Error(`could not resolve ref(s): ${missing.join(", ")}; nothing was posted`);
    }

    const byRef = new Map(resolved.map((entry) => [entry.refId, entry.threadId]));
    const { owner, repo, prNumber } = sessionData.meta;
    const result = await postRepliesAsOneReview({
        owner,
        repo,
        number: prNumber,
        replies: rows.map((row) => ({ threadId: byRef.get(row.ref) ?? row.ref, body: row.body })),
    });

    const outcome = batchOutcome(result, `${owner}/${repo}#${prNumber}`);

    for (const line of outcome.lines) {
        if (line.level === "ok") {
            out.println(chalk.green(line.text));
        } else {
            out.error(line.level === "warn" ? chalk.yellow(line.text) : chalk.red(line.text));
        }
    }

    if (outcome.failed) {
        process.exitCode = 1;
    }
}

async function respondCommand(
    refs: string,
    message: string,
    options: { session?: string; resolve?: boolean }
): Promise<void> {
    const sessionMgr = new ReviewSessionManager();
    const sessionId = options.session;
    if (!sessionId) {
        throw new Error("Session ID required. Use -s <session-id>");
    }

    const sessionData = await sessionMgr.loadSession(sessionId);
    if (!sessionData) {
        throw new Error(`Session not found or expired: ${sessionId}`);
    }

    const refIds = refs
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    const resolved = sessionMgr.resolveRefIds(sessionData, refIds);
    const missing = resolved.filter((r) => !r.thread);
    if (missing.length > 0) {
        out.error(chalk.yellow(`Warning: could not resolve ref(s): ${missing.map((r) => r.refId).join(", ")}`));
    }

    const threadIds = [...new Set(resolved.filter((r) => r.thread).map((r) => r.threadId))];

    if (threadIds.length === 0) {
        throw new Error("No valid thread refs resolved");
    }

    const showProgress = threadIds.length > 1;

    if (options.resolve) {
        const result = await batchReplyAndResolve(threadIds, message, {
            onProgress: showProgress ? (done, total) => out.printlnErr(chalk.dim(`  [${done}/${total}]`)) : undefined,
        });

        if (result.failed.length) {
            out.error(chalk.red(`Failed: ${result.errors.join("; ")}`));
        }

        if (result.replied === 0 && result.failed.length > 0) {
            throw new Error(`All thread mutations failed: ${result.errors.join("; ")}`);
        }

        out.println(chalk.green(`Replied to ${result.replied}, resolved ${result.resolved} thread(s)`));
    } else {
        const result = await batchReply(threadIds, message, {
            onProgress: showProgress ? (done, total) => out.printlnErr(chalk.dim(`  [${done}/${total}]`)) : undefined,
        });

        if (result.failed.length) {
            out.error(chalk.red(`Failed: ${result.errors.join("; ")}`));
        }

        if (result.replied === 0 && result.failed.length > 0) {
            throw new Error(`All thread mutations failed: ${result.errors.join("; ")}`);
        }

        out.println(chalk.green(`Replied to ${result.replied} thread(s)`));
    }
}

async function resolveCommand(refs: string, options: { session?: string }): Promise<void> {
    const sessionMgr = new ReviewSessionManager();
    const sessionId = options.session;
    if (!sessionId) {
        throw new Error("Session ID required. Use -s <session-id>");
    }

    const sessionData = await sessionMgr.loadSession(sessionId);
    if (!sessionData) {
        throw new Error(`Session not found or expired: ${sessionId}`);
    }

    const refIds = refs
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    const resolved = sessionMgr.resolveRefIds(sessionData, refIds);
    const missing = resolved.filter((r) => !r.thread);
    if (missing.length > 0) {
        out.error(chalk.yellow(`Warning: could not resolve ref(s): ${missing.map((r) => r.refId).join(", ")}`));
    }

    const threadIds = [...new Set(resolved.filter((r) => r.thread).map((r) => r.threadId))];

    if (threadIds.length === 0) {
        throw new Error("No valid thread refs resolved");
    }

    const showProgress = threadIds.length > 1;
    const result = await batchResolveThreads(threadIds, {
        onProgress: showProgress ? (done, total) => out.printlnErr(chalk.dim(`  [${done}/${total}]`)) : undefined,
    });

    out.println(chalk.green(`Resolved ${result.resolved} thread(s)`));
    if (result.failed.length) {
        out.error(chalk.red(`Failed: ${result.errors.join("; ")}`));
    }
}

async function sessionsCommand(): Promise<void> {
    const sessionMgr = new ReviewSessionManager();
    const sessions = await sessionMgr.listSessions();

    if (sessions.length === 0) {
        out.println("No review sessions found.");
        return;
    }

    out.println(`Review Sessions (${sessions.length}):\n`);
    for (const s of sessions) {
        const age = formatRelativeTime(new Date(s.createdAt), { compact: true });
        out.println(
            `  ${s.sessionId.padEnd(30)}  PR #${String(s.prNumber).padEnd(6)}  ${s.owner}/${s.repo}  ${String(s.threadCount).padEnd(3)} threads  ${age}`
        );
    }
}

async function summaryCommand(options: { session?: string; full?: boolean }): Promise<void> {
    const sessionMgr = new ReviewSessionManager();
    const sessionId = options.session;
    if (!sessionId) {
        throw new Error("Session ID required. Use -s <session-id>");
    }

    const sessionData = await sessionMgr.loadSession(sessionId);
    if (!sessionData) {
        throw new Error(`Session not found or expired: ${sessionId}`);
    }

    const prComments = sessionData.prComments ?? [];
    out.println(formatPrCommentsLLM(prComments, sessionId, { allBodies: true, fullComments: options.full }));
}

/**
 * Create review command for commander
 */
export function createReviewCommand(): Command {
    const cmd = new Command("review")
        .enablePositionalOptions()
        .description(
            `Fetch and display GitHub PR review threads

Examples:
  $ ${toolCommand("github review")} 137                                              # Show review threads for PR #137
  $ ${toolCommand("github review")} https://github.com/owner/repo/pull/137           # Show review threads from URL
  $ ${toolCommand("github review")} 137 -u                                           # Show only unresolved threads
  $ ${toolCommand("github review")} 137 --json                                       # Output as JSON
  $ ${toolCommand("github review")} 137 --md -g                                      # Save as grouped markdown file
  $ ${toolCommand("github review")} 137 --respond "ok" -t <thread-id>                # Reply to a thread
  $ ${toolCommand("github review")} 137 --resolve-thread -t <thread-id>              # Mark a thread as resolved
  $ ${toolCommand("github review")} 137 --respond "fixed" --resolve-thread -t <thread-id>  # Reply AND resolve

  Batch operations (comma-separated thread IDs):
  $ ${toolCommand("github review")} 137 --resolve-thread -t id1,id2,id3              # Resolve multiple threads
  $ ${toolCommand("github review")} 137 --respond "Fixed" -t id1,id2                 # Reply to multiple threads
  $ ${toolCommand("github review")} 137 --respond "Fixed" --resolve-thread -t id1,id2,id3  # Reply+resolve batch

  LLM mode (session-based with refs):
  $ ${toolCommand("github review")} 137 --llm                                            # Compact L1 summary with refs
  $ ${toolCommand("github review")} 137 --llm -u -s pr137-session                        # Unresolved only, named session
  $ ${toolCommand("github review expand")} t1,t3 -s pr137-20260308-143025                # Expand threads to full detail
  $ ${toolCommand("github review respond")} t1 "Fixed in abc123" --resolve -s pr137-...  # Reply + resolve
  $ ${toolCommand("github review resolve")} t1,t2,t3 -s pr137-...                        # Resolve threads
  $ ${toolCommand("github review sessions")}                                              # List review sessions
  $ ${toolCommand("github review summary")} -s pr137-...                                  # Show PR-level review summaries`
        )
        .argument("<pr>", "PR number or full GitHub URL")
        .option("--repo <owner/repo>", "Repository (auto-detected from URL or git)")
        .option("-u, --unresolved-only", "Show only unresolved threads", false)
        .option("-g, --group-by-file", "Group threads by file path", false)
        .option("-m, --md", "Save output as markdown file to .claude/github/reviews/", false)
        .option("-j, --json", "Output as JSON", false)
        .option("-r, --respond <message>", "Reply to a thread with this message")
        .option("-t, --thread-id <ids>", "Thread ID(s) for reply/resolve (comma-separated for batch)")
        .option("-R, --resolve-thread", "Mark a thread as resolved", false)
        .option("--resolve", "Alias for --resolve-thread", false)
        .option("--llm", "LLM-optimized output with session (compact refs)", false)
        .option("--full-comments", "Show full bot comment bodies in LLM output", false)
        .option("-s, --session <id>", "Review session ID")
        .option("-v, --verbose", "Enable verbose logging")
        .option("--no-pr-comments", "Hide PR-level review summaries and conversation comments")
        .option("-a, --author <login>", "Filter threads by reviewer login (case-insensitive)")
        .option("-w, --worktree [path]", "Switch to/create worktree for PR branch")
        .option("--save [path]", "Save review output persistently (default: .claude/reviews/)")
        .action(async (input, opts) => {
            try {
                await reviewCommand(input, opts);
            } catch (error) {
                logger.error({ error }, "Review command failed");
                out.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
                process.exit(1);
            }
        });

    cmd.addCommand(
        new Command("expand")
            .description("Expand thread refs to show full detail")
            .argument("<refs>", "Thread refs (comma-separated, e.g. t1,t3,t5)")
            .option("-s, --session <id>", "Review session ID")
            .option("--full", "Print every comment as its author wrote it, folded sections included", false)
            .option("--repo <owner/repo>", "Repository")
            .action(async (refs: string, opts: { session?: string; repo?: string; full?: boolean }) => {
                try {
                    await expandCommand(refs, opts);
                } catch (error) {
                    out.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
                    process.exit(1);
                }
            })
    );

    cmd.addCommand(
        new Command("respond")
            .description("Reply to review threads by ref ID")
            .argument("<refs>", "Thread refs (comma-separated, e.g. t1,t3)")
            .argument("<message>", "Reply message")
            .option("-s, --session <id>", "Review session ID")
            .option("--resolve", "Also resolve the threads after replying", false)
            .action(async (refs: string, message: string, opts: { session?: string; resolve?: boolean }) => {
                try {
                    await respondCommand(refs, message, opts);
                } catch (error) {
                    out.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
                    process.exit(1);
                }
            })
    );

    cmd.addCommand(
        new Command("respond-batch")
            .description(
                'Reply to several threads, each with its own text, as one review (JSONL: {"ref","body"} per line)'
            )
            .argument("<file>", 'JSONL file, one {"ref": "t1", "body": "…"} per line')
            .option("-s, --session <id>", "Review session ID")
            .action(async (file: string, opts: { session?: string }) => {
                try {
                    await respondBatchCommand(file, opts);
                } catch (error) {
                    out.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
                    process.exit(1);
                }
            })
    );

    cmd.addCommand(
        new Command("resolve")
            .description("Resolve review threads by ref ID")
            .argument("<refs>", "Thread refs (comma-separated, e.g. t1,t3,t5)")
            .option("-s, --session <id>", "Review session ID")
            .action(async (refs: string, opts: { session?: string }) => {
                try {
                    await resolveCommand(refs, opts);
                } catch (error) {
                    out.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
                    process.exit(1);
                }
            })
    );

    cmd.addCommand(
        new Command("comment")
            .description(
                "Write to a PR's review: a reply in a thread (--thread) or a new comment on a line (--file --line); a pending review draft unless --now publishes it"
            )
            .argument("<pr>", "PR number or full GitHub URL")
            .option("--repo <owner/repo>", "Repository (auto-detected from URL or git)")
            .option("--body-file <path>", "The comment text (markdown), read from this file")
            .option("--body <text>", "The comment text, inline")
            .option("--thread <id>", "Reply in this review thread (PRRT_… node id)")
            .option("--file <path>", "A new comment on this file (repo-relative)")
            .option("--line <n>", "…at this line of the file")
            .option("--start-line <n>", "…spanning from this line to --line (a multi-line comment)")
            .option("--old-side", "The line is on the old side of the diff (deleted lines)", false)
            .option("--now", "Publish at once, visible to everyone; default is a pending review draft", false)
            .option("--json", "Print the result as JSON", false)
            .action(
                async (
                    input: string,
                    opts: {
                        repo?: string;
                        bodyFile?: string;
                        body?: string;
                        thread?: string;
                        file?: string;
                        line?: string;
                        startLine?: string;
                        oldSide: boolean;
                        now: boolean;
                        json: boolean;
                    }
                ) => {
                    try {
                        const parsed = parseGitHubUrl(input, opts.repo || (await detectRepoFromGit()) || undefined);

                        if (!parsed) {
                            throw new Error("Invalid input. Please provide a GitHub PR URL or number.");
                        }

                        const body = opts.bodyFile ? await Bun.file(opts.bodyFile).text() : (opts.body ?? "");
                        const result = await postReviewComment({
                            owner: parsed.owner,
                            repo: parsed.repo,
                            number: parsed.number,
                            body,
                            threadId: opts.thread,
                            path: opts.file,
                            line: opts.line === undefined ? undefined : Number(opts.line),
                            startLine: opts.startLine === undefined ? undefined : Number(opts.startLine),
                            side: opts.oldSide ? "LEFT" : "RIGHT",
                            publish: opts.now,
                        });

                        if (opts.json) {
                            out.result(result);
                            return;
                        }

                        // Status, not a result: stderr. `--json` is the machine-readable stdout.
                        out.log.success(
                            result.publish
                                ? `Posted (${result.kind}) ${result.url ?? result.commentId}`
                                : `Added to your pending review (${result.kind}); submit the review on GitHub to publish it`
                        );
                    } catch (error) {
                        logger.error({ error }, "github review comment failed");
                        out.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
                        process.exit(1);
                    }
                }
            )
    );

    cmd.addCommand(
        new Command("sessions").description("List review sessions").action(async () => {
            try {
                await sessionsCommand();
            } catch (error) {
                out.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
                process.exit(1);
            }
        })
    );

    cmd.addCommand(
        new Command("summary")
            .description("Show the PR-level review bodies and conversation comments")
            .option("-s, --session <id>", "Review session ID")
            .option("--full", "Print every comment as its author wrote it, folded sections included", false)
            .action(async (opts: { session?: string; full?: boolean }) => {
                try {
                    await summaryCommand(opts);
                } catch (error) {
                    out.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
                    process.exit(1);
                }
            })
    );

    return cmd;
}
