// Review thread output formatting - terminal (chalk), markdown, JSON
// Extracted from src/github-pr/index.ts, adapted to use chalk

import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve as pathResolve } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatRelativeTime } from "@genesiscz/utils/format";
import type { ParsedReviewThread, PRLevelComment, ReviewData } from "@genesiscz/utils/github/types";
import { SafeJSON } from "@genesiscz/utils/json";
import { compactComment, foldedLine, placesOutside } from "@genesiscz/utils/review-text/compact";
import chalk from "chalk";

// =============================================================================
// Terminal Formatting (chalk)
// =============================================================================

function formatDiffHunk(
    diffHunk: string | null,
    targetLine: number | null = null,
    startLine: number | null = null
): string {
    if (!diffHunk) {
        return "";
    }

    const lines = diffHunk.split("\n");

    // Parse @@ header for line tracking
    let currentLine = 0;
    let canTrackLines = false;
    const headerMatch = lines[0]?.match(/@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (headerMatch && targetLine) {
        currentLine = parseInt(headerMatch[1], 10);
        canTrackLines = true;
    }
    const rangeStart = startLine ?? targetLine ?? 0;
    const rangeEnd = targetLine ?? 0;

    return lines
        .map((line, idx) => {
            if (line.startsWith("@@")) {
                return chalk.cyan(line);
            }

            let isTarget = false;
            if (canTrackLines && idx > 0) {
                if (line.startsWith("-")) {
                    // Removed lines don't advance new-file counter
                } else {
                    isTarget = currentLine >= rangeStart && currentLine <= rangeEnd;
                    currentLine++;
                }
            }

            const marker = isTarget ? chalk.bold.white("-> ") : "   ";
            if (line.startsWith("+")) {
                return marker + chalk.green(line);
            }
            if (line.startsWith("-")) {
                return `   ${chalk.red(line)}`;
            }
            return marker + chalk.dim(line);
        })
        .join("\n");
}

function formatSuggestion(suggestion: string | null, diffHunk: string | null): string {
    if (!suggestion) {
        return "";
    }

    const suggestionLines = suggestion.split("\n");

    let output = `\n${chalk.bold.yellow("Suggested Change:")}\n`;
    output += `${chalk.dim("```diff")}\n`;

    // If we have a diff hunk, try to find the lines being replaced
    if (diffHunk) {
        const hunkLines = diffHunk.split("\n");
        const removedLines = hunkLines.filter((l) => l.startsWith("-") && !l.startsWith("---"));
        for (const line of removedLines) {
            output += `${chalk.red(line)}\n`;
        }
    }

    // Show the suggestion as added lines
    for (const line of suggestionLines) {
        output += `${chalk.green(`+${line}`)}\n`;
    }

    output += `${chalk.dim("```")}\n`;
    return output;
}

function formatThread(thread: ParsedReviewThread): string {
    const severityColor =
        thread.severity === "high" ? chalk.red : thread.severity === "medium" ? chalk.yellow : chalk.green;
    const severityText = thread.severity.toUpperCase();
    const statusIcon = thread.status === "resolved" ? chalk.green("OK") : chalk.red("X");
    const statusText = thread.status === "resolved" ? "RESOLVED" : "UNRESOLVED";

    let output = "\n";
    output += `${chalk.cyan("=".repeat(90))}\n`;
    output +=
        chalk.bold(`[THREAD #${thread.threadNumber} ${thread.threadId}] `) +
        severityColor.bold(severityText) +
        ` - ${thread.title}\n`;
    output += `${chalk.cyan("=".repeat(90))}\n`;

    output += `${chalk.bold("Status:")}   ${statusIcon} ${statusText}`;
    if (thread.replies.length > 0) {
        output += chalk.dim(` (${thread.replies.length} ${thread.replies.length === 1 ? "reply" : "replies"})`);
    }
    output += "\n";

    output += `${chalk.bold("File:")}     ${chalk.cyan(thread.file)}`;
    if (thread.startLine && thread.startLine !== thread.line) {
        output += chalk.yellow(`:${thread.startLine}-${thread.line}`);
    } else if (thread.line) {
        output += chalk.yellow(`:${thread.line}`);
    }
    output += "\n";

    output += `${chalk.bold("Author:")}   ${thread.author}\n`;
    output += `${chalk.bold("Thread ID:")} #${thread.threadNumber} (${chalk.dim(thread.threadId)})\n`;
    output += `${chalk.bold("First Comment ID:")} ${chalk.dim(thread.firstCommentId)}\n`;

    output += `\n${chalk.bold.magenta("Issue:")}\n${thread.issue}\n`;

    // Show diff context if available
    if (thread.diffHunk) {
        output += `\n${chalk.bold.blue("Code Context:")}\n`;
        output += `${formatDiffHunk(thread.diffHunk, thread.line, thread.startLine)}\n`;
    }

    // Show suggestion if available
    if (thread.suggestedCode) {
        output += formatSuggestion(thread.suggestedCode, thread.diffHunk);
    }

    // Show replies if any
    if (thread.replies.length > 0) {
        output += `\n${chalk.bold.cyan("Replies:")}\n`;
        for (const reply of thread.replies) {
            const bodyLines = reply.body.split("\n");
            output += `${chalk.dim(`  > ${reply.author} (`)}${chalk.dim(reply.id)}${chalk.dim("): ")}${bodyLines[0]}\n`;
            for (const line of bodyLines.slice(1)) {
                if (line.trim()) {
                    output += `${chalk.dim("  > ")}${line}\n`;
                } else {
                    output += "\n";
                }
            }
            output += "\n";
        }
    }

    return output;
}

function formatSummary(data: ReviewData, shownCount: number): string {
    const { stats } = data;

    let output = "\n";
    output += `${chalk.cyan(`+${"=".repeat(88)}+`)}\n`;
    output +=
        chalk.cyan("|") +
        chalk.bold(`  PR #${data.prNumber}: `) +
        data.title.substring(0, 70).padEnd(78) +
        chalk.cyan("|") +
        "\n";
    output += `${chalk.cyan("|") + `  Repository: ${data.owner}/${data.repo}`.padEnd(87) + chalk.cyan("|")}\n`;

    if (data.headRefName && data.baseRefName) {
        output += `${chalk.cyan("|") + `  Branch: ${data.headRefName} → ${data.baseRefName}`.padEnd(87) + chalk.cyan("|")}\n`;
    }

    output += `${chalk.cyan("|") + `  Status: ${data.state}`.padEnd(87) + chalk.cyan("|")}\n`;
    output += `${chalk.cyan(`+${"=".repeat(88)}+`)}\n`;

    output += "\n";
    const showingText = shownCount !== stats.total ? ` (showing ${shownCount})` : "";
    output += `${chalk.bold("Summary: ")}${stats.total} threads${showingText} (`;
    output += `${(stats.unresolved > 0 ? chalk.red : chalk.green)(`${stats.unresolved} unresolved`)}, `;
    output += `${chalk.green(`${stats.resolved} resolved`)})\n`;
    output += `   HIGH: ${stats.high}  |  MEDIUM: ${stats.medium}  |  LOW: ${stats.low}\n`;

    return output;
}

function formatPrLevelComments(prComments: PRLevelComment[]): string {
    if (prComments.length === 0) {
        return "";
    }

    const stateLabel: Record<string, string> = {
        APPROVED: chalk.green("APPROVED"),
        CHANGES_REQUESTED: chalk.red("CHANGES_REQUESTED"),
        COMMENTED: chalk.yellow("COMMENTED"),
        DISMISSED: chalk.dim("DISMISSED"),
    };

    let output = `\n${chalk.cyan("=".repeat(90))}\n`;
    output += chalk.bold(`PR-LEVEL COMMENTS (${prComments.length})\n`);
    output += `${chalk.cyan("=".repeat(90))}\n`;

    for (const c of prComments) {
        output += "\n";
        const label =
            c.type === "review" && c.reviewState
                ? (stateLabel[c.reviewState] ?? chalk.white(c.reviewState))
                : chalk.white("COMMENT");
        const date = c.createdAt.slice(0, 10);
        output += `${label} ${chalk.bold(`@${c.author}`)} ${chalk.dim(date)}\n`;
        output += `${c.body}\n`;
    }

    return output;
}

/**
 * Format review data for terminal output (colorized)
 */
export function formatReviewTerminal(data: ReviewData, groupByFile: boolean): string {
    const { threads } = data;
    let output = formatSummary(data, threads.length);

    if (data.prComments && data.prComments.length > 0) {
        output += formatPrLevelComments(data.prComments);
    }

    if (threads.length === 0) {
        output += chalk.dim("\nNo review comments found.\n");
        return output;
    }

    if (groupByFile) {
        const byFile = new Map<string, ParsedReviewThread[]>();
        for (const thread of threads) {
            const existing = byFile.get(thread.file) ?? [];
            existing.push(thread);
            byFile.set(thread.file, existing);
        }

        for (const [file, fileThreads] of byFile) {
            output += `\n${chalk.dim("-".repeat(90))}\n`;
            output += `${chalk.bold.cyan(`FILE: ${file}`) + chalk.dim(` (${fileThreads.length} threads)`)}\n`;
            output += `${chalk.dim("-".repeat(90))}\n`;

            for (const thread of fileThreads) {
                output += formatThread(thread);
            }
        }
    } else {
        for (const thread of threads) {
            output += formatThread(thread);
        }
    }

    return output;
}

// =============================================================================
// Markdown Formatting
// =============================================================================

function formatMarkdownThread(thread: ParsedReviewThread): string {
    const severityEmoji = thread.severity === "high" ? "[HIGH]" : thread.severity === "medium" ? "[MED]" : "[LOW]";
    const statusEmoji = thread.status === "resolved" ? "[OK]" : "[X]";

    let output = `### Thread #${thread.threadNumber} (${thread.threadId}): ${thread.title}\n\n`;

    output += `| Property | Value |\n`;
    output += `|----------|-------|\n`;
    output += `| **Status** | ${statusEmoji} ${thread.status.toUpperCase()} |\n`;
    output += `| **Severity** | ${severityEmoji} ${thread.severity.toUpperCase()} |\n`;
    const lineRef =
        thread.startLine && thread.startLine !== thread.line
            ? `:${thread.startLine}-${thread.line}`
            : thread.line
              ? `:${thread.line}`
              : "";
    output += `| **File** | \`${thread.file}${lineRef}\` |\n`;
    output += `| **Author** | @${thread.author} |\n`;
    output += `| **Thread ID** | #${thread.threadNumber} (\`${thread.threadId}\`) |\n`;
    output += `| **First Comment ID** | \`${thread.firstCommentId}\` |\n`;
    if (thread.replies.length > 0) {
        output += `| **Replies** | ${thread.replies.length} |\n`;
    }
    output += "\n";

    output += `**Issue:**\n\n${thread.issue}\n\n`;

    if (thread.diffHunk) {
        const mdLineRef =
            thread.startLine && thread.startLine !== thread.line
                ? `lines ${thread.startLine}-${thread.line}`
                : thread.line
                  ? `line ${thread.line}`
                  : null;
        const lineNote = mdLineRef ? `> Comment targets **${mdLineRef}**\n\n` : "";
        output += `<details>\n<summary>Code Context</summary>\n\n${lineNote}\`\`\`diff\n${thread.diffHunk}\n\`\`\`\n\n</details>\n\n`;
    }

    if (thread.suggestedCode) {
        const suggested = thread.suggestedCode.endsWith("\n") ? thread.suggestedCode : `${thread.suggestedCode}\n`;
        output += `**Suggested Change:**\n\n\`\`\`suggestion\n${suggested}\`\`\`\n\n`;
    }

    if (thread.replies.length > 0) {
        output += `**Replies:**\n\n`;
        for (const reply of thread.replies) {
            const indentedBody = reply.body
                .split("\n")
                .map((line) => `  ${line}`)
                .join("\n");
            output += `- **@${reply.author}** (\`${reply.id}\`):\n${indentedBody}\n\n`;
        }
    }

    output += "---\n\n";
    return output;
}

function formatPrLevelCommentsMarkdown(prComments: PRLevelComment[]): string {
    if (prComments.length === 0) {
        return "";
    }

    let output = `## PR-Level Comments\n\n`;

    for (const c of prComments) {
        const stateLabel = c.type === "review" && c.reviewState ? ` — ${c.reviewState}` : "";
        const date = c.createdAt.slice(0, 10);
        output += `### @${c.author}${stateLabel} (${date})\n\n`;
        output += `${c.body}\n\n`;
        output += `---\n\n`;
    }

    return output;
}

/**
 * Format review data as markdown
 */
export function formatReviewMarkdown(data: ReviewData, groupByFile: boolean): string {
    const { threads, stats } = data;

    let output = `# PR Review: #${data.prNumber}\n\n`;
    output += `**${data.title}**\n\n`;
    output += `| | |\n`;
    output += `|---|---|\n`;
    output += `| **Repository** | [${data.owner}/${data.repo}](https://github.com/${data.owner}/${data.repo}/pull/${data.prNumber}) |\n`;

    if (data.headRefName && data.baseRefName) {
        output += `| **Branch** | \`${data.headRefName}\` → \`${data.baseRefName}\` |\n`;
    }

    output += `| **State** | ${data.state} |\n`;
    output += `| **Generated** | ${new Date().toISOString()} |\n\n`;

    output += `## Summary\n\n`;
    output += `| Metric | Count |\n`;
    output += `|--------|-------|\n`;
    output += `| Total Threads | ${stats.total}${threads.length !== stats.total ? ` (showing ${threads.length})` : ""} |\n`;
    output += `| [X] Unresolved | ${stats.unresolved} |\n`;
    output += `| [OK] Resolved | ${stats.resolved} |\n`;
    output += `| [HIGH] High Priority | ${stats.high} |\n`;
    output += `| [MED] Medium Priority | ${stats.medium} |\n`;
    output += `| [LOW] Low Priority | ${stats.low} |\n\n`;

    if (data.prComments && data.prComments.length > 0) {
        output += formatPrLevelCommentsMarkdown(data.prComments);
    }

    if (threads.length === 0) {
        output += `*No review comments found.*\n`;
        return output;
    }

    output += `## Review Threads\n\n`;

    if (groupByFile) {
        const byFile = new Map<string, ParsedReviewThread[]>();
        for (const thread of threads) {
            const existing = byFile.get(thread.file) ?? [];
            existing.push(thread);
            byFile.set(thread.file, existing);
        }

        for (const [file, fileThreads] of byFile) {
            output += `### \`${file}\`\n\n`;
            output += `*${fileThreads.length} thread(s)*\n\n`;
            for (const thread of fileThreads) {
                output += formatMarkdownThread(thread);
            }
        }
    } else {
        for (const thread of threads) {
            output += formatMarkdownThread(thread);
        }
    }

    return output;
}

// =============================================================================
// JSON Formatting
// =============================================================================

/**
 * Format review data as JSON
 */
export function formatReviewJSON(data: ReviewData): string {
    return SafeJSON.stringify(
        {
            repository: `${data.owner}/${data.repo}`,
            prNumber: data.prNumber,
            title: data.title,
            state: data.state,
            stats: data.stats,
            threads: data.threads,
            prComments: data.prComments ?? [],
        },
        null,
        2
    );
}

// =============================================================================
// File Output
// =============================================================================

export interface SaveReviewParams {
    content: string;
    prNumber: number;
    save?: boolean | string;
    repo?: string;
    originalCwd?: string;
}

/**
 * Save review markdown to a file.
 *
 * - Without `save`: saves to `/tmp/github/reviews/<repo>/pr-<n>-<ts>.md`
 * - `save: true`: saves to `.claude/reviews/pr-<n>-<ts>.md`
 * - `save: "<path>"`: resolves relative to `originalCwd` (or cwd)
 */
export async function saveReviewMarkdown(params: SaveReviewParams): Promise<string> {
    const { content, prNumber, save, repo, originalCwd } = params;
    const now = new Date();
    const datetime = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const filename = `pr-${prNumber}-${datetime}.md`;
    const baseCwd = originalCwd ?? process.cwd();

    let filePath: string;

    if (typeof save === "string") {
        const treatAsDirectory = /[\\/]$/.test(save);
        const target = pathResolve(baseCwd, save);

        if (treatAsDirectory || !extname(target)) {
            mkdirSync(target, { recursive: true });
            filePath = join(target, filename);
        } else {
            mkdirSync(dirname(target), { recursive: true });
            filePath = target;
        }
    } else if (save) {
        const reviewsDir = join(baseCwd, ".claude", "reviews");
        mkdirSync(reviewsDir, { recursive: true });
        filePath = join(reviewsDir, filename);
    } else {
        const repoSlug = repo ?? "unknown";
        const tmpDir = join(tmpdir(), "github", "reviews", repoSlug);
        mkdirSync(tmpDir, { recursive: true });
        filePath = join(tmpDir, filename);
    }

    await Bun.write(filePath, content);
    return filePath;
}

// =============================================================================
// LLM-Optimized Formatting (plain text, token-efficient)
// =============================================================================

/**
 * Format review data as compact L1 summary for LLM consumption.
 * Shows thread list with ref IDs (t1, t2, ...) for progressive drill-down.
 */
export function formatReviewLLM(data: ReviewData, sessionId: string): string {
    const { threads, stats } = data;

    let output = `=== PR Review Session: ${sessionId} ===\n`;
    output += `PR #${data.prNumber}: ${data.title} | ${data.state} | ${data.owner}/${data.repo}\n`;

    if (data.headRefName && data.baseRefName) {
        output += `Branch: ${data.headRefName} → ${data.baseRefName}\n`;
    }

    output += `Stats: ${stats.total} threads (${stats.unresolved} unresolved) | HIGH: ${stats.high} | MED: ${stats.medium} | LOW: ${stats.low}\n`;
    output += "\n";

    if (threads.length === 0) {
        output += "No review threads found.\n";
        return output;
    }

    output += "Threads:\n";

    for (const thread of threads) {
        const ref = `t${thread.threadNumber}`;
        const status = thread.status === "resolved" ? "RESOLVED" : "UNRESOLVED";
        const sev = thread.severity.toUpperCase();
        const age = formatRelativeTime(new Date(thread.createdAt), { compact: true });
        const replies = thread.replies.length > 0 ? `${thread.replies.length}r` : "";

        const parts = [ref, status, sev, replies, threadPlace(thread), thread.title, `@${thread.author}`, age].filter(
            Boolean
        );
        output += `  ${parts.join("  ")}\n`;
    }

    output += "\n";
    output += `Expand: ${toolCommand("github review expand")} t1 -s ${sessionId}\n`;
    output += `Respond: ${toolCommand("github review respond")} t1 "message" -s ${sessionId}\n`;
    output += `Resolve: ${toolCommand("github review resolve")} t1,t2 -s ${sessionId}\n`;

    return output;
}

/** Where a thread sits: `file:line`, `file:start-line` for a range, or the file alone. */
function threadPlace(thread: ParsedReviewThread): string {
    if (!thread.line) {
        return thread.file;
    }

    const isRange = thread.startLine && thread.startLine !== thread.line;
    return isRange ? `${thread.file}:${thread.startLine}-${thread.line}` : `${thread.file}:${thread.line}`;
}

const HUNK_TAIL_LINES = 15;

/**
 * The end of a long hunk, where GitHub anchors the comment. Only a thread whose line moved out of its hunk still has a
 * long one: `trimDiffHunk` finds no line to centre on and keeps the whole file diff, up to 450 lines in a new file.
 */
function hunkTail(diffHunk: string): string {
    const [header, ...lines] = diffHunk.split("\n");
    const left = lines.length - HUNK_TAIL_LINES;

    return left > HUNK_TAIL_LINES
        ? [header, `[${left} earlier lines of this hunk left out]`, ...lines.slice(-HUNK_TAIL_LINES)].join("\n")
        : diffHunk;
}

/**
 * Format a single thread in full detail (L2 view). Comment bodies are compact (`compactComment`): sections that repeat
 * the finding for an agent or describe the run are named, not printed. `full` prints every body as its author wrote it.
 */
export function formatThreadExpanded(
    thread: ParsedReviewThread,
    sessionId: string,
    options: { full?: boolean } = {}
): string {
    const age = formatRelativeTime(new Date(thread.createdAt), { compact: true });
    const place = threadPlace(thread);
    let hasFolded = false;
    const bodyText = (body: string): string => {
        if (options.full) {
            return body;
        }

        const { text, folded } = compactComment(body, { known: [place] });
        hasFolded ||= folded.length > 0;
        return [text, foldedLine(folded)].filter((part) => part !== "").join("\n");
    };

    let output = `=== Session: ${sessionId} | Thread t${thread.threadNumber} ===\n\n`;
    output += `Thread #${thread.threadNumber}: ${thread.title}\n`;
    output += `Status: ${thread.status.toUpperCase()} | Severity: ${thread.severity.toUpperCase()}\n`;
    output += `File: ${place} | Author: @${thread.author} | ${age}\n`;
    output += `Thread ID: ${thread.threadId}\n`;
    output += "\n";

    const issue = bodyText(thread.issue);
    output += `Issue:\n${issue}\n\n`;

    if (thread.diffHunk) {
        const hunk = options.full ? thread.diffHunk : hunkTail(thread.diffHunk);
        hasFolded ||= hunk !== thread.diffHunk;
        output += `Diff Context:\n${hunk}\n\n`;
    }

    // The suggestion is cut out of the issue, so the compact view does not print it a second time.
    if (thread.suggestedCode && (options.full || !issue.includes(thread.suggestedCode))) {
        output += `Suggested Change:\n\`\`\`suggestion\n${thread.suggestedCode}\n\`\`\`\n\n`;
    }

    if (thread.replies.length > 0) {
        output += `Replies (${thread.replies.length}):\n`;
        for (const reply of thread.replies) {
            const replyAge = formatRelativeTime(new Date(reply.createdAt), { compact: true });
            output += `  @${reply.author} (${replyAge}): ${bodyText(reply.body)}\n`;
        }
        output += "\n";
    }

    if (hasFolded) {
        output += `Full text: ${toolCommand("github review expand")} t${thread.threadNumber} -s ${sessionId} --full\n`;
    }

    output += `Respond: ${toolCommand("github review respond")} t${thread.threadNumber} "message" -s ${sessionId}\n`;
    output += `Resolve: ${toolCommand("github review resolve")} t${thread.threadNumber} -s ${sessionId}\n`;

    return output;
}

type CommentWithUrl = PRLevelComment & { url?: string };

const STATUS_PLACES_SHOWN = 6;

/** GitHub says whether an app wrote the comment; a session saved before that field existed has only the login. */
function isBot(comment: CommentWithUrl): boolean {
    return (
        comment.isBot ?? /\[bot\]$|^eve-bot|^(?:coderabbitai|gemini-code-assist|github-actions)$/i.test(comment.author)
    );
}

/**
 * A bot's PR-level comment on one line: its status, its progress, its count of findings, and the `path:line` places it
 * names that no thread holds (`threadPlaces`), because a review body can carry findings that never became a thread.
 */
export function collapseBotComment(comment: CommentWithUrl, threadPlaces: readonly string[] = []): string {
    const { text: visibleBody, folded } = compactComment(comment.body);
    const lines = visibleBody.split("\n");
    const status =
        lines.find((line) => line.trim() && !/^\s*>?\s*\[!\w+\]\s*$/.test(line))?.trim() ??
        comment.reviewState ??
        "(empty comment)";
    const progressBody = visibleBody.split(/previous runs/i, 1)[0];
    const progressLines = progressBody.split("\n");
    const run = progressBody.match(/\brun\s*#?\s*\d+\b(?=\s*(?:$|[^\s\w]))/im)?.[0];
    const checked = progressLines
        .filter((line) => /^\s*[-*]\s*\[x\]/i.test(line))
        .at(-1)
        ?.replace(/^\s*[-*]\s*\[x\]\s*/i, "")
        .trim();
    const findings = progressBody.match(/\b\d+\s+(?:[\w-]+\s+){0,2}findings?\b|\bfindings?\s*[:|]\s*\d+\b/i)?.[0];
    const sha = progressBody.match(
        /\b(?:head(?:\s+(?:commit|sha|oid))?|commit(?:\s+sha)?)[\s*]*[:|=]?[\s`*]*([a-f0-9]{7,40})\b/i
    )?.[1];
    const named = [visibleBody, ...folded.flatMap((section) => section.places)].join("\n");
    const places = placesOutside(threadPlaces, named);
    const more = places.length > STATUS_PLACES_SHOWN ? `, +${places.length - STATUS_PLACES_SHOWN}` : "";
    return [
        `@${comment.author}`,
        status.slice(0, 240),
        run && !status.includes(run) ? run : undefined,
        checked,
        findings,
        sha ? `head ${sha}` : undefined,
        places.length > 0 ? `names ${places.slice(0, STATUS_PLACES_SHOWN).join(", ")}${more}` : undefined,
        comment.url,
    ]
        .filter(Boolean)
        .join(" | ")
        .replace(/[\r\n]+/g, " ");
}

/**
 * Format PR-level comments (review bodies and conversation comments) for LLM consumption.
 *
 * A bot's comment is one line, unless `allBodies` asks for the text; bodies are compact, unless `fullComments` asks for
 * them as written.
 */
export function formatPrCommentsLLM(
    prComments: CommentWithUrl[],
    sessionId: string,
    options: { fullComments?: boolean; allBodies?: boolean; threads?: readonly ParsedReviewThread[] } = {}
): string {
    if (prComments.length === 0) {
        return "No PR-level comments.\n";
    }

    const threadPlaces = (options.threads ?? []).map(threadPlace);
    let hasShortened = false;
    let output = `=== PR-Level Comments (${prComments.length}) | Session: ${sessionId} ===\n\n`;

    for (const c of prComments) {
        if (!options.fullComments && !options.allBodies && isBot(c)) {
            output += `${collapseBotComment(c, threadPlaces)}\n`;
            hasShortened = true;
            continue;
        }

        const { text, folded } = options.fullComments ? { text: c.body, folded: [] } : compactComment(c.body);
        hasShortened ||= folded.length > 0;
        const stateLabel = c.type === "review" && c.reviewState ? ` [${c.reviewState}]` : "";
        const date = c.createdAt.slice(0, 10);
        output += `--- @${c.author}${stateLabel} (${date}) ---\n`;
        output += `${[text, foldedLine(folded)].filter((part) => part !== "").join("\n")}\n\n`;
    }

    if (hasShortened) {
        const summary = `${toolCommand("github review summary")} -s ${sessionId}`;
        output += options.allBodies ? `Full text: ${summary} --full\n` : `Bodies: ${summary} (as written: --full)\n`;
    }

    return output;
}
