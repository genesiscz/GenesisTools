import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { out } from "@genesiscz/utils/logger";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import type { Command } from "commander";
import pc from "picocolors";
import { withMeetingsClient } from "../lib/service/client";
import { fail } from "../lib/shared";
import type { MeetingSourcesReport, SourceFactReport } from "../lib/source-report-schema";

const COLORS: Record<SourceFactReport["state"], (text: string) => string> = {
    whole: (text) => text,
    part: pc.yellow,
    none: pc.dim,
};

function print({ sources, summary }: MeetingSourcesReport): void {
    out.println(escapeTerminalControls(summary));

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
    program
        .command("sources")
        .argument("<meeting>", "a meeting id, a unique prefix, last, or wisprflow:<id>")
        .description(
            "What each source of a meeting gave: which one gave the words, and how much of the meeting each one saw and heard"
        )
        .option("--json", "print { meeting, lengthSec, sources, incomplete, summary } as JSON")
        .action(sources);
}
