import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { out } from "@genesiscz/utils/logger";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import type { Command } from "commander";
import pc from "picocolors";
import type { MarksCheck, MarksCheckReport, MarksVerdict } from "../lib/own-recording/marks-check-schema";
import { withMeetingsClient } from "../lib/service/client";
import { fail } from "../lib/shared";
import type { MeetingSourcesReport, SourceFactReport } from "../lib/source-report-schema";

const COLORS: Record<SourceFactReport["state"], (text: string) => string> = {
    whole: (text) => text,
    part: pc.yellow,
    none: pc.dim,
};

const VERDICTS: Record<MarksVerdict, { word: string; color: (text: string) => string }> = {
    works: { word: "works", color: pc.green },
    gaps: { word: "gaps", color: pc.yellow },
    silent: { word: "no mark", color: pc.red },
    unread: { word: "not read", color: pc.red },
    "no-call": { word: "no call", color: pc.dim },
};

function verdictText({ verdict, text }: Pick<MarksCheck, "verdict" | "text">): string {
    const { word, color } = VERDICTS[verdict];
    return `${color(word)}. ${escapeTerminalControls(text)}`;
}

function printChecks({ summary, checks }: MarksCheckReport): void {
    out.println(escapeTerminalControls(summary.text));

    // A recording without a call has nothing to say, so the count of the first line is enough for many of them.
    for (const check of checks.filter((one) => one.verdict !== "no-call" || checks.length === 1)) {
        out.println("");
        out.println(pc.bold(check.meeting));
        out.println(`  ${verdictText(check)}`);

        if (check.shape) {
            out.println(pc.dim(`  Shape of the window: ${check.shape.path}`));
        }
    }
}

async function check(ref: string | undefined, opts: { since?: string; json?: boolean }): Promise<void> {
    try {
        const params = { ...(ref ? { meeting: ref } : {}), ...(opts.since ? { since: opts.since } : {}) };
        const report = await withInterrupt((signal) =>
            withMeetingsClient((client) => client.call("meetings.sources.check", params, { signal }))
        );

        if (opts.json) {
            out.result(report);
        } else {
            printChecks(report);
        }
    } catch (error) {
        fail(error);
    }
}

function print({ sources, summary, marks }: MeetingSourcesReport): void {
    out.println(escapeTerminalControls(summary));

    if (marks) {
        out.println(`Our own speaker marks: ${verdictText(marks)}`);
    }

    for (const { label, ownsWords, facts } of sources) {
        out.println("");
        out.println(`${pc.bold(escapeTerminalControls(label))}${ownsWords ? " (gave the words)" : ""}`);

        for (const { label: fact, state, text } of facts) {
            out.println(`  ${fact}: ${COLORS[state](escapeTerminalControls(text))}`);
        }
    }
}

async function sources(ref: string, opts: { json?: boolean }): Promise<void> {
    try {
        const report = await withInterrupt((signal) =>
            withMeetingsClient((client) => client.call("meeting.sources", { meeting: ref }, { signal }))
        );

        if (opts.json) {
            out.result(report);
        } else {
            print(report);
        }
    } catch (error) {
        fail(error);
    }
}

export function registerSourcesCommand(program: Command): void {
    const command = program
        .command("sources")
        .argument("<meeting>", "a meeting id, a unique prefix, last, or wisprflow:<id>")
        .description(
            "What each source of a meeting gave: which one gave the words, and how much of the meeting each one saw and heard"
        )
        .option("--json", "print { meeting, lengthSec, sources, incomplete, marks?, summary } as JSON")
        .action(sources);
    command
        .command("check")
        .argument("[meeting]", "a meeting id, a unique prefix, or last; every recording without it")
        .description(
            "Whether the speakers that our own recorder read from the call window can be believed, by the sound and by the other sources"
        )
        .option("--since <date>", "recordings from this date (YYYY-MM-DD or an ISO time)")
        .option("--json", "print { since?, summary, checks } as JSON")
        .action((ref: string | undefined, _: unknown, own: Command) => check(ref, own.optsWithGlobals()));
}
