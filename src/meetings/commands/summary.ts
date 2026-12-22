import { isInteractive } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { ui } from "@genesiscz/utils/cli/ui";
import { formatDateTime } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import { guessMarker } from "@genesiscz/utils/transcribe/apply";
import type { Command } from "commander";
import { withJob } from "../lib/engine-jobs/gate";
import { withMeetingsClient } from "../lib/service/client";
import { fail } from "../lib/shared";
import type { SummaryAsk, SummaryPoint, SummaryPreview, SummaryRead } from "../lib/summary-schema";

interface SummaryOptions {
    json?: boolean;
    make?: boolean;
    yes?: boolean;
}

function pointRows(point: SummaryPoint | SummaryAsk): string[] {
    const owner = "owner" in point ? point.owner : undefined;
    const name = owner && (owner.guess ? guessMarker(owner.name, undefined) : owner.name);
    const text = name && !point.text.startsWith(name) ? `${name}: ${point.text}` : point.text;
    return [
        `  - ${text}`,
        ...point.lines.map(
            ({ line, at, speaker, text }) => `      ${at ?? "no time"}  line ${line}  ${speaker}: ${text}`
        ),
    ];
}

function printSummary(read: SummaryRead): void {
    const { summary } = read;

    if (!summary) {
        ui.info(read.note ?? "No summary yet.");
        return;
    }

    const by = summary.model ? ` by ${summary.model}` : "";
    const rows = [`${read.title}  ${read.meeting}`, `Made ${formatDateTime(summary.madeAt)}${by}`];
    const sections = [
        ["Decisions", summary.decisions],
        ["Asks", summary.asks],
        ["Open questions", summary.questions],
    ] as const;

    for (const [title, points] of sections) {
        rows.push("", points.length === 0 ? `${title}: none` : title, ...points.flatMap(pointRows));
    }

    for (const row of rows) {
        out.println(escapeTerminalControls(row));
    }

    if (read.note) {
        ui.warn(read.note);
    }

    if (summary.dropped > 0) {
        ui.dim(
            `Left out: ${summary.dropped} of the model's points, which cited no line or a line that does not exist.`
        );
    }

    if (summary.asks.some((ask) => ask.owner?.guess)) {
        ui.dim("[Name] is a guess: nobody confirmed that voice, or no cited line shows the name.");
    }
}

function priceText({ account, maxListPriceUsd }: SummaryPreview): string {
    if (maxListPriceUsd === undefined) {
        return "its price is not known";
    }

    const price = `at most about $${maxListPriceUsd.toFixed(4)} at list price`;
    return account?.billing === "subscription" ? `${price}, paid by the subscription` : price;
}

function previewRows(preview: SummaryPreview): string[] {
    const { account, tokens, replaces } = preview;
    const where = account
        ? `${account.name} (${account.provider}, ${account.billing}), model ${preview.model}`
        : "a server, which picks its own account";
    const unchanged = replaces?.state === "current" ? " The transcript did not change since." : "";
    return [
        `Sends ${preview.lines} lines of "${escapeTerminalControls(preview.title)}" to ${where}.`,
        `At most about ${tokens.inputMax} tokens in and ${tokens.answerMax} out: ${priceText(preview)}.`,
        ...(replaces ? [`Replaces the summary of ${formatDateTime(replaces.madeAt)}.${unchanged}`] : []),
    ];
}

/** Shows what a new summary sends and costs, and asks. False: nothing is sent, and the reason is printed. */
async function agreed(preview: SummaryPreview, meeting: string, opts: SummaryOptions): Promise<boolean> {
    if (preview.refusal) {
        fail(preview.refusal.text);
        return false;
    }

    for (const row of previewRows(preview)) {
        ui.info(row);
    }

    if (opts.yes) {
        return true;
    }

    if (!isInteractive()) {
        fail(`Nothing was sent. To send it: ${toolCommand("meetings", "summary", meeting, "--make", "--yes")}`);
        return false;
    }

    const message = preview.replaces ? "Send it and replace the saved summary?" : "Send it?";
    const yes = await p.confirm({ message, initialValue: false, cancel: "back" });

    if (p.isCancel(yes) || !yes) {
        ui.dim("Nothing was sent.");
        return false;
    }

    return true;
}

async function summary(ref: string, opts: SummaryOptions): Promise<void> {
    try {
        await withMeetingsClient(async (client) => {
            if (opts.make) {
                const preview = await client.call("meeting.summary.preview", { meeting: ref });

                if (!(await agreed(preview, ref, opts))) {
                    return;
                }

                const made = await withInterrupt((signal) =>
                    client.call(
                        "meeting.summary.make",
                        { meeting: preview.meeting, ...(preview.replaces ? { replace: true } : {}) },
                        { signal }
                    )
                );

                if (!made.made) {
                    fail(made.text);
                    return;
                }
            }

            const read = await client.call("meeting.summary", { meeting: ref });

            if (opts.json) {
                out.result(SafeJSON.stringify(withJob(read), { strict: true }, 2));
            } else {
                printSummary(read);
            }
        });
    } catch (error) {
        fail(error);
    }
}

export function registerSummaryCommand(program: Command): void {
    program
        .command("summary")
        .argument("<meeting>", "a meeting id, a unique prefix, last, or wisprflow:<id>")
        .description("Show the saved summary of a meeting: decisions, asks and open questions, each with its lines")
        .option("--make", "ask the model for a new one, after a preview of what it sends and costs")
        .option("-y, --yes", "with --make: send it without the question")
        .option("--json", "print { meeting, title, state, note?, summary? } as JSON")
        .action(summary);
}
