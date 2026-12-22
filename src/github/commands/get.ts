// Get file content command implementation

import { resolve } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { copyToClipboard } from "@genesiscz/utils/clipboard";
import { getOctokit } from "@genesiscz/utils/github/octokit";
import { withRetry } from "@genesiscz/utils/github/rate-limit";
import type { GitHubCommitUrl } from "@genesiscz/utils/github/types";
import { buildRawGitHubUrl, parseGitHubCommitUrl, parseGitHubFileUrl } from "@genesiscz/utils/github/url-parser";
import { setGlobalVerbose, verbose } from "@genesiscz/utils/github/utils";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import chalk from "chalk";
import { Command } from "commander";

interface GetOptions {
    ref?: string;
    output?: string;
    clipboard?: boolean;
    lines?: string;
    raw?: boolean;
    verbose?: boolean;
    format?: "md" | "json";
}

interface FileContent {
    content: string;
    path: string;
    ref: string;
    size: number;
    sha: string;
    url: string;
}

/**
 * Fetch file content from GitHub
 */
async function fetchFileContent(
    owner: string,
    repo: string,
    path: string,
    ref: string,
    useRaw: boolean
): Promise<FileContent> {
    if (useRaw) {
        // Fetch via raw.githubusercontent.com (faster, no base64 decoding)
        const rawUrl = buildRawGitHubUrl(owner, repo, ref, path);
        verbose({ verbose: true }, `Fetching from: ${rawUrl}`);

        const response = await fetch(rawUrl);
        if (!response.ok) {
            if (response.status === 404) {
                throw new Error(`File not found: ${path} at ref ${ref}`);
            }
            throw new Error(`Failed to fetch file: ${response.status} ${response.statusText}`);
        }

        const content = await response.text();
        return {
            content,
            path,
            ref,
            size: content.length,
            sha: "", // Not available from raw URL
            url: `https://github.com/${owner}/${repo}/blob/${ref}/${path}`,
        };
    }

    // Fetch via GitHub API (includes metadata, handles larger files)
    const octokit = getOctokit();

    verbose({ verbose: true }, `Fetching via API: ${owner}/${repo}/${path}@${ref}`);

    const { data } = await withRetry(
        () =>
            octokit.rest.repos.getContent({
                owner,
                repo,
                path,
                ref,
            }),
        { label: `GET /repos/${owner}/${repo}/contents/${path}` }
    );

    // Handle directory response
    if (Array.isArray(data)) {
        throw new Error(
            `Path is a directory, not a file: ${path}\n` +
                `Use a tree URL to fetch directory contents: ` +
                `https://github.com/${owner}/${repo}/tree/${ref}/${path}`
        );
    }

    // Handle file response
    if (data.type !== "file") {
        throw new Error(`Unexpected content type: ${data.type}`);
    }

    // Decode base64 content
    const content = Buffer.from(data.content, "base64").toString("utf-8");

    return {
        content,
        path: data.path,
        ref,
        size: data.size,
        sha: data.sha,
        url: data.html_url || `https://github.com/${owner}/${repo}/blob/${ref}/${path}`,
    };
}

interface DirectoryEntry {
    name: string;
    path: string;
    type: "file" | "dir" | "symlink" | "submodule";
    size: number;
    download_url: string | null;
}

/**
 * Fetch all file contents from a GitHub directory
 */
async function fetchDirectoryContents(
    owner: string,
    repo: string,
    path: string,
    ref: string,
    options: GetOptions
): Promise<string> {
    const octokit = getOctokit();

    verbose(options, `Fetching directory listing: ${owner}/${repo}/${path}@${ref}`);

    const { data } = await withRetry(
        () =>
            octokit.rest.repos.getContent({
                owner,
                repo,
                path,
                ref,
            }),
        { label: `GET /repos/${owner}/${repo}/contents/${path}` }
    );

    if (!Array.isArray(data)) {
        throw new Error(`Expected directory listing but got a single file: ${path}`);
    }

    const entries = data as DirectoryEntry[];
    const files = entries.filter((entry) => entry.type === "file");

    if (files.length === 0) {
        return `Directory ${path} contains no files (${entries.length} entries total, all subdirectories).`;
    }

    verbose(options, `Found ${files.length} files in directory (${entries.length} total entries)`);

    const parts: string[] = [];

    for (const file of files) {
        verbose(options, `Fetching: ${file.path}`);

        try {
            const { data } = await withRetry(() =>
                octokit.rest.repos.getContent({
                    owner,
                    repo,
                    path: file.path,
                    ref,
                })
            );

            if ("content" in data && data.content) {
                const content = Buffer.from(data.content, "base64").toString("utf-8");
                parts.push(`--- FILE: ${file.path} ---`);
                parts.push(content);
                parts.push("");
            } else {
                parts.push(`--- FILE: ${file.path} ---`);
                parts.push(`[No content available]`);
                parts.push("");
            }
        } catch (err) {
            parts.push(`--- FILE: ${file.path} ---`);
            parts.push(`[Error fetching file: ${err instanceof Error ? err.message : err}]`);
            parts.push("");
        }
    }

    return parts.join("\n");
}

/**
 * Extract specific lines from content
 */
function extractLines(content: string, lineStart?: number, lineEnd?: number): string {
    if (!lineStart) {
        return content;
    }

    const lines = content.split("\n");
    const start = Math.max(0, lineStart - 1); // Convert to 0-indexed
    const end = lineEnd ? Math.min(lines.length, lineEnd) : lineStart;

    return lines.slice(start, end).join("\n");
}

export async function getCommand(input: string, options: GetOptions): Promise<void> {
    if (options.verbose) {
        setGlobalVerbose(true);
    }

    // Parse URL
    const parsed = parseGitHubFileUrl(input);

    if (!parsed) {
        const commitParsed = parseGitHubCommitUrl(input);

        if (commitParsed) {
            await handleCommitUrl(commitParsed, options);
            return;
        }

        out.error(chalk.red("Invalid GitHub URL."));
        out.printlnErr(chalk.dim("\nSupported formats:"));
        out.printlnErr(chalk.dim("  https://github.com/owner/repo/blob/branch/path/to/file"));
        out.printlnErr(chalk.dim("  https://github.com/owner/repo/blame/tag/path/to/file"));
        out.printlnErr(chalk.dim("  https://github.com/owner/repo/tree/branch/path/to/dir"));
        out.printlnErr(chalk.dim("  https://raw.githubusercontent.com/owner/repo/ref/path"));
        out.printlnErr(chalk.dim("  https://github.com/owner/repo/commit/SHA"));
        out.printlnErr(chalk.dim("  Any of the above with #L10 or #L10-L20 line references"));
        await out.flush();
        process.exit(1);
    }

    // Override ref if provided via option
    const ref = options.ref || parsed.ref;

    // Parse line range from --lines option if provided
    let lineStart = parsed.lineStart;
    let lineEnd = parsed.lineEnd;

    if (options.lines) {
        const lineMatch = options.lines.match(/^(\d+)(?:-(\d+))?$/);
        if (lineMatch) {
            lineStart = parseInt(lineMatch[1], 10);
            lineEnd = lineMatch[2] ? parseInt(lineMatch[2], 10) : undefined;
        } else {
            out.error(chalk.red("Invalid --lines format. Use: 10 or 10-20"));
            process.exit(1);
        }
    }

    verbose(options, `Parsed: ${parsed.owner}/${parsed.repo}/${parsed.path}@${ref}`);
    if (lineStart) {
        verbose(options, `Lines: ${lineStart}${lineEnd ? `-${lineEnd}` : ""}`);
    }

    try {
        // Handle directory URLs
        if (parsed.isDirectory) {
            const content = await fetchDirectoryContents(parsed.owner, parsed.repo, parsed.path, ref, options);

            if (options.clipboard) {
                await copyToClipboard(content, { silent: true });
                out.println(chalk.green(`✔ Copied directory ${parsed.path} to clipboard`));
            } else if (options.output) {
                const outputPath = resolve(options.output);
                await Bun.write(outputPath, content);
                out.println(chalk.green(`✔ Written to ${outputPath}`));
            } else {
                out.println(content);
            }

            return;
        }

        // Fetch file content
        const file = await fetchFileContent(parsed.owner, parsed.repo, parsed.path, ref, options.raw ?? false);

        // Extract lines if specified
        const content = extractLines(file.content, lineStart, lineEnd);

        // Output
        if (options.clipboard) {
            await copyToClipboard(content, { silent: true });
            out.println(chalk.green(`✔ Copied ${file.path} to clipboard`));
            if (lineStart) {
                out.println(chalk.dim(`  Lines: ${lineStart}${lineEnd ? `-${lineEnd}` : ""}`));
            }
        } else if (options.output) {
            const outputPath = resolve(options.output);
            await Bun.write(outputPath, content);
            out.println(chalk.green(`✔ Written to ${outputPath}`));
        } else {
            // Output to stdout
            out.println(content);
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        out.error(chalk.red(`Error: ${message}`));
        process.exit(1);
    }
}

interface GetCommitData {
    sha: string;
    message: string;
    author: { name: string; date: string };
    files: Array<{ filename: string; status: string; additions: number; deletions: number; patch?: string }>;
    stats: { additions: number; deletions: number; total: number };
    url: string;
}

async function fetchCommit(owner: string, repo: string, sha: string): Promise<GetCommitData> {
    const octokit = getOctokit();

    const { data } = await withRetry(() => octokit.rest.repos.getCommit({ owner, repo, ref: sha }), {
        label: `GET /repos/${owner}/${repo}/commits/${sha}`,
    });

    return {
        sha: data.sha,
        message: data.commit.message,
        author: {
            name: data.commit.author?.name ?? "unknown",
            date: data.commit.author?.date ?? "",
        },
        files: (data.files ?? []).map((f) => ({
            filename: f.filename,
            status: f.status ?? "modified",
            additions: f.additions,
            deletions: f.deletions,
            patch: f.patch,
        })),
        stats: {
            additions: data.stats?.additions ?? 0,
            deletions: data.stats?.deletions ?? 0,
            total: data.stats?.total ?? 0,
        },
        url: data.html_url,
    };
}

function formatCommitMd(commit: GetCommitData): string {
    const lines: string[] = [];
    lines.push(`commit ${commit.sha}`);
    lines.push(`Author: ${commit.author.name}`);
    lines.push(`Date:   ${commit.author.date}`);
    lines.push("");
    lines.push(`    ${commit.message.replace(/\n/g, "\n    ")}`);
    lines.push("");
    lines.push(`${commit.files.length} files changed: +${commit.stats.additions} -${commit.stats.deletions}`);
    lines.push("");

    for (const file of commit.files) {
        lines.push(`--- a/${file.filename}`);
        lines.push(`+++ b/${file.filename}`);

        if (file.patch) {
            lines.push(file.patch);
        }

        lines.push("");
    }

    return lines.join("\n");
}

async function handleCommitUrl(parsed: GitHubCommitUrl, options: GetOptions): Promise<void> {
    const commit = await fetchCommit(parsed.owner, parsed.repo, parsed.sha);

    const content = options.format === "json" ? SafeJSON.stringify(commit, null, 2) : formatCommitMd(commit);

    if (options.clipboard) {
        await copyToClipboard(content, { silent: true });
        out.println(chalk.green(`✔ Copied commit ${commit.sha.slice(0, 7)} to clipboard`));
    } else if (options.output) {
        const outputPath = resolve(options.output);
        await Bun.write(outputPath, content);
        out.println(chalk.green(`✔ Written to ${outputPath}`));
    } else {
        out.println(content);
    }
}

export function createGetCommand(): Command {
    const cmd = new Command("get")
        .description("Get file or directory content from a GitHub URL")
        .argument("<url>", "GitHub file URL (blob, blame, tree, or raw)")
        .option("-r, --ref <ref>", "Override branch/tag/commit ref")
        .option("-l, --lines <range>", "Line range (e.g., 10 or 10-20)")
        .option("-o, --output <file>", "Write to file")
        .option("-c, --clipboard", "Copy to clipboard")
        .option("--raw", "Fetch via raw.githubusercontent.com (faster, less metadata)")
        .option("-f, --format <format>", "Output format: md (default) or json")
        .option("-v, --verbose", "Enable verbose logging")
        .addHelpText(
            "after",
            `
Examples:
  # Get file from blob URL
  ${toolCommand("github get")} https://github.com/owner/repo/blob/main/package.json

  # Get specific lines
  ${toolCommand("github get")} https://github.com/owner/repo/blob/main/src/index.ts --lines 10-50

  # Get from blame URL (same content, different source)
  ${toolCommand("github get")} https://github.com/owner/repo/blame/v1.0.0/README.md

  # Get from raw URL
  ${toolCommand("github get")} https://raw.githubusercontent.com/owner/repo/main/data.json

  # Override ref to get different version
  ${toolCommand("github get")} https://github.com/owner/repo/blob/main/file.ts --ref v2.0.0

  # Copy to clipboard
  ${toolCommand("github get")} https://github.com/owner/repo/blob/main/file.ts -c

  # Use URL with line references
  ${toolCommand("github get")} "https://github.com/owner/repo/blob/main/file.ts#L10-L20"

  # Get all files in a directory
  ${toolCommand("github get")} https://github.com/owner/repo/tree/main/src/utils

  # Get commit diff
  ${toolCommand("github get")} https://github.com/owner/repo/commit/abc1234

  # Get commit as JSON
  ${toolCommand("github get")} https://github.com/owner/repo/commit/abc1234 --format json
`
        )
        .action(async (url, opts) => {
            try {
                await getCommand(url, opts);
            } catch (error) {
                logger.error({ error }, "Get command failed");
                out.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
                process.exit(1);
            }
        });

    return cmd;
}
