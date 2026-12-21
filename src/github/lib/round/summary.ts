/**
 * The round's "Review fixes" comment, rendered from the reply file. The time is Europe/Prague; a bot's billed
 * handle is written by its label, so the comment spends no chat message.
 */
import { type CodeExcerpt, hasThread, type ReplyItem, type RoundReplies, replyMode, type Verdict } from "./reply-file";
import { reviewerOf, withoutBilledMentions } from "./reviewers";

const VERDICT_WORDS: Record<Verdict, string> = {
    fixed: "accepted",
    "partly-fixed": "partially accepted",
    rejected: "rejected",
    "already-done": "already done",
    "belongs-elsewhere": "belongs to another PR",
    "no-change": "no change needed",
    deferred: "deferred to a later round",
};

function minuteInPrague(now: Date): string {
    return new Intl.DateTimeFormat("sv-SE", {
        timeZone: "Europe/Prague",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
    })
        .format(now)
        .replace(",", "");
}

function code(label: string, excerpt: CodeExcerpt): string[] {
    return [
        `- **${label}**:`,
        `  \`\`\`${excerpt.lang}`,
        ...excerpt.code
            .replace(/\n+$/, "")
            .split("\n")
            .map((line) => `  ${line}`),
        "  ```",
    ];
}

export function renderRoundSummary({
    replies,
    repo,
    commits,
    now,
}: {
    replies: RoundReplies;
    repo: string;
    commits: Array<{ sha: string; subject: string }>;
    now: Date;
}): string {
    const commitLink = (sha: string) => `[${sha.slice(0, 9)}](https://github.com/${repo}/commit/${sha})`;
    const section = (item: ReplyItem): string[] => {
        const heading = `## ${item.title} (${reviewerOf(item.reviewer).label}${hasThread(item) ? "" : ", no thread"})`;
        const lines = [heading, `- **Context**: ${item.context}`];

        if (item.model && item.model !== replies.model && item.model !== replies.judge) {
            lines.push(`- **Judge**: ${item.model}`);
        }

        if (item.commits && item.commits.length > 0) {
            lines.push(`- **Commit(s)**: ${item.commits.map(commitLink).join(", ")}`);
        }

        lines.push(`- **Verdict**: ${VERDICT_WORDS[item.verdict]}${item.verdictNote ? ` (${item.verdictNote})` : ""}`);

        if (item.verdict === "deferred") {
            lines.push(`- **Deferred because**: ${item.reason}`);
        }

        if (item.codeBefore) {
            lines.push(...code("Code before", item.codeBefore));
        }

        if (item.codeAfter) {
            lines.push(...code("Code after", item.codeAfter));
        }

        if (item.howFixed) {
            lines.push(`- **How was this fixed**: ${item.howFixed}`);
        }

        // a thread resolved without a reply gets its answer here and nowhere else
        if (hasThread(item) && replyMode(item) === "silent") {
            lines.push(`- **Reply** (thread resolved, no thread reply): ${item.reply}`);
        } else if (!item.howFixed && !["fixed", "partly-fixed", "deferred"].includes(item.verdict)) {
            lines.push(`- **Why**: ${item.reply}`);
        }

        lines.push(`- **Confidence**: ${item.confidence}%`, "");
        return lines;
    };

    const threadItems = replies.items.filter(hasThread);
    const markdown = [
        `# Review fixes ${minuteInPrague(now)} from ${replies.model}${replies.judge ? ` judged by ${replies.judge}` : ""}`,
        "",
        replies.intro,
        "",
        ...replies.items.flatMap(section),
        ...(replies.alsoInPush?.length
            ? ["## Also in this push", ...replies.alsoInPush.map((line) => `- ${line}`), ""]
            : []),
        ...(commits.length > 0
            ? ["## Commits this round", ...commits.map((c) => `- ${commitLink(c.sha)} ${c.subject}`), ""]
            : []),
        ...(threadItems.length > 0
            ? [
                  `<sub>Threads: ${threadItems.map((i) => `${i.ref ?? i.where} ${VERDICT_WORDS[i.verdict]}`).join(" · ")}</sub>`,
                  "",
              ]
            : []),
    ].join("\n");

    return withoutBilledMentions(markdown);
}
