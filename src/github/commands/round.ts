import { ReviewSessionManager } from "@app/github/lib/review-session";
import { auditThreads } from "@app/github/lib/round/audit";
import { defaultRoundIO } from "@app/github/lib/round/io";
import { type PostRoundResult, postRound, postSummary } from "@app/github/lib/round/post";
import { parseRoundReplies, REPLY_FILE_SHAPE, type RoundReplies } from "@app/github/lib/round/reply-file";
import { renderRoundSummary } from "@app/github/lib/round/summary";
import { readPullThreads } from "@app/github/lib/round/threads";
import { suggestCommand } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { createGit } from "@genesiscz/utils/git/core";
import { detectRepoFromGit } from "@genesiscz/utils/github/url-parser";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import chalk from "chalk";
import { Command } from "commander";

const PHASES = ["round", "final"] as const;

interface PostOptions {
    phase?: string | boolean;
    resolve: boolean;
    only?: string;
    dryRun?: boolean;
    session?: string;
    repo?: string;
    resolveAfterS?: string;
    json?: boolean;
}

interface SummaryOptions {
    range?: string;
    out?: string;
    post?: boolean;
    part?: string;
    repo?: string;
    cwd?: string;
    json?: boolean;
}

/** The parsed reply file, or null after every problem was printed and the exit code set to 2. */
async function loadReplies(path: string, json?: boolean): Promise<RoundReplies | null> {
    const file = Bun.file(path);
    const parsed = (await file.exists())
        ? parseRoundReplies(await file.text())
        : { ok: false as const, problems: [`$: no such file: ${path}`] };

    if (parsed.ok) {
        return parsed.replies;
    }

    process.exitCode = 2;

    if (json) {
        out.result({ ok: false, problems: parsed.problems });
    } else {
        out.error(chalk.red(`${path} is not a valid reply file:\n  - ${parsed.problems.join("\n  - ")}`));
        out.error(`\n${REPLY_FILE_SHAPE}`);
    }

    return null;
}

async function repoOf(given: string | undefined): Promise<string> {
    const repo = given ?? (await detectRepoFromGit());

    if (!repo) {
        throw new Error("could not tell the repository: pass --repo owner/name");
    }

    return repo;
}

/** A `t<N>` ref without a threadId names a thread of one review session; turn it into the thread's id. */
async function withSessionThreads(replies: RoundReplies, sessionId: string): Promise<RoundReplies> {
    const manager = new ReviewSessionManager();
    const session = await manager.loadSession(sessionId);

    if (!session) {
        throw new Error(`Session not found or expired: ${sessionId}`);
    }

    if (session.meta.prNumber !== replies.pr) {
        throw new Error(`session ${sessionId} is of PR #${session.meta.prNumber}, the file is of #${replies.pr}`);
    }

    return {
        ...replies,
        items: replies.items.map((item) => {
            if (item.threadId || !/^t\d+$/.test(item.ref ?? "")) {
                return item;
            }

            const [found] = manager.resolveRefIds(session, [item.ref ?? ""]);
            return found?.thread ? { ...item, threadId: found.threadId } : item;
        }),
    };
}

function printPost(result: PostRoundResult, dryRun: boolean): void {
    const would = dryRun ? "would " : "";

    for (const row of result.failed) {
        out.println(`FAILED ${row.threadId}: ${row.error}`);
    }

    out.println(
        `${dryRun ? "DRY RUN, nothing done. " : ""}${would}post ${result.posted.length}, ${result.alreadyAnswered.length} already answered, ${would}resolve ${result.resolved.length}, ${result.leftOpen.length} left open, ${result.failed.length} failed${result.failed.length > 0 ? " (run the same command again)" : ""}`
    );

    for (const row of result.leftOpen) {
        out.println(`LEFT OPEN ${row.threadId} ${row.where}: ${row.why}`);
    }
}

async function postCommand(path: string, options: PostOptions): Promise<void> {
    const phase = await pickEnumFlag({
        tool: "tools github",
        subcommand: ["round", "post"],
        flag: "--phase",
        given: options.phase ?? true,
        values: PHASES,
    });

    if (!phase) {
        return;
    }

    const loaded = await loadReplies(path, options.json);

    if (!loaded) {
        return;
    }

    const after = options.resolveAfterS === undefined ? undefined : Number(options.resolveAfterS);

    if (after !== undefined && !(after >= 0)) {
        throw new Error(`--resolve-after-s must be a number of seconds, got ${options.resolveAfterS}`);
    }

    const result = await postRound({
        repo: await repoOf(options.repo),
        replies: options.session ? await withSessionThreads(loaded, options.session) : loaded,
        phase,
        resolve: options.resolve,
        only: options.only
            ?.split(",")
            .map((name) => name.trim())
            .filter(Boolean),
        dryRun: options.dryRun,
        resolveAfterMs: after === undefined ? undefined : after * 1000,
    });

    if (result.failed.length > 0) {
        process.exitCode = 1;
    }

    if (options.json) {
        out.result(result);
        return;
    }

    printPost(result, options.dryRun === true);
}

async function summaryCommand(path: string, options: SummaryOptions): Promise<void> {
    const replies = await loadReplies(path, options.json);

    if (!replies) {
        return;
    }

    const repo = await repoOf(options.repo);
    const commits = options.range
        ? await createGit({ cwd: options.cwd ?? process.cwd() }).log({ range: options.range, reverse: true })
        : [];
    const body = renderRoundSummary({ replies, repo, commits, now: new Date() });

    if (options.out) {
        await Bun.write(options.out, body);
    }

    const sent = options.post
        ? await postSummary({ repo, pr: replies.pr, round: replies.round, part: options.part, body })
        : undefined;

    if (options.json) {
        out.result({ body, out: options.out, ...sent });
        return;
    }

    if (sent) {
        out.println(sent.posted ? `posted ${sent.url}` : `already posted ${sent.url}`);
    } else if (options.out) {
        out.println(options.out);
    } else {
        out.println(body);
    }
}

async function auditCommand(prs: string[], options: { repo?: string; show: string; json?: boolean }): Promise<void> {
    const show = Number(options.show);

    if (!Number.isInteger(show) || show < 0 || prs.some((pr) => !/^\d+$/.test(pr))) {
        throw new Error(
            `usage: ${suggestCommand(toolCommand("github round audit"), { add: ["<pr>"] })} with whole numbers`
        );
    }

    const repo = await repoOf(options.repo);
    const reports = [];

    for (const pr of prs.map(Number)) {
        const { client } = defaultRoundIO({ repo, pr });
        const result = auditThreads(await readPullThreads(client, { repo, pr }));

        if (result.unanswered.length > 0) {
            process.exitCode = 1;
        }

        reports.push({
            pr,
            total: result.total,
            open: result.open,
            answered: result.answered,
            deferred: result.deferred,
            unanswered: result.unanswered.map((thread) => ({
                threadId: thread.id,
                where: thread.line ? `${thread.path}:${thread.line}` : thread.path,
                opener: thread.opener,
                last: thread.replies.at(-1)?.author ?? thread.opener,
            })),
        });
    }

    if (options.json) {
        out.result(reports);
        return;
    }

    for (const report of reports) {
        const deferred = report.deferred > 0 ? `; ${report.deferred} of them deferred, they stay open` : "";
        out.println(
            `#${report.pr}: ${report.total} threads, ${report.open} open, ${report.answered} end with our reply, ${report.unanswered.length} without${deferred}`
        );
        const printed = show > 0 ? report.unanswered.slice(0, show) : report.unanswered;

        for (const row of printed) {
            out.println(`   no reply: ${row.threadId} ${row.where} (opened by ${row.opener}, last by ${row.last})`);
        }

        const hidden = report.unanswered.length - printed.length;

        if (hidden > 0) {
            out.println(`   !!! ${hidden} MORE unanswered thread(s) on #${report.pr} NOT PRINTED. Print all: --show 0`);
        }
    }
}

/** A failed read or write of a round verb: exit 2 for the audit, whose 1 means "a thread has no reply". */
function guarded<A extends unknown[]>(run: (...args: A) => Promise<void>, code = 1): (...args: A) => Promise<void> {
    return async (...args) => {
        try {
            await run(...args);
        } catch (error) {
            logger.error({ error }, "github round failed");
            out.error(chalk.red(`Error: ${error instanceof Error ? error.message : SafeJSON.stringify(error)}`));
            process.exitCode = code;
        }
    };
}

export function createRoundCommand(): Command {
    const cmd = new Command("round").description(
        "A review round: check the reply file, post the summary, answer and resolve the threads, audit them"
    );

    cmd.command("check")
        .description("Validate a reply file; exit 2 lists every problem with its JSON path")
        .argument("<file>", "Reply file (JSON)")
        .option("--json", "Print the result as JSON")
        .action(
            guarded(async (file: string, options: { json?: boolean }) => {
                const replies = await loadReplies(file, options.json);

                if (!replies) {
                    return;
                }

                if (options.json) {
                    out.result({ ok: true, items: replies.items.length });
                    return;
                }

                out.println(`ok: PR #${replies.pr}, round ${replies.round}, ${replies.items.length} items`);
            })
        );

    cmd.command("summary")
        .description("Render the round's summary comment; --post sends it once per PR, round and part")
        .argument("<file>", "Reply file (JSON)")
        .option("--range <a..b>", "List the round's commits")
        .option("--out <file>", "Write the markdown to this file")
        .option("--post", "Post it on the PR")
        .option("--part <name>", "Tell apart two summaries of one round")
        .option("--repo <owner/name>", "Repository (default: of the current folder)")
        .option("--cwd <dir>", "Git folder of --range")
        .option("--json", "Print the result as JSON")
        .action(guarded(summaryCommand));

    cmd.command("post")
        .description("Answer and resolve the round's threads; safe to run again")
        .argument("<file>", "Reply file (JSON)")
        .option("--phase [phase]", "round (mid loop) or final (no more rounds)")
        .option("--no-resolve", "Resolve nothing")
        .option("--only <ids>", "Refs or thread ids, comma-separated")
        .option("--dry-run", "Say what would be posted and resolved")
        .option("-s, --session <id>", "Review session, for items that name a thread by t<N> only")
        .option("--resolve-after-s <seconds>", "Final phase: how long a reply stays before its thread closes (60)")
        .option("--repo <owner/name>", "Repository (default: of the current folder)")
        .option("--json", "Print the result as JSON")
        .action(guarded(postCommand));

    cmd.command("audit")
        .description("Does every open thread end with our reply? Exit 1 while one does not")
        .argument("<pr...>", "PR numbers")
        .option("--repo <owner/name>", "Repository (default: of the current folder)")
        .option("--show <n>", "Unanswered threads listed per PR, 0 for all", "200")
        .option("--json", "Print the result as JSON")
        .action(guarded(auditCommand, 2));

    return cmd;
}
