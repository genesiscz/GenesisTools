import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import { formatClock } from "@genesiscz/utils/transcribe/clock";
import type { Command } from "commander";
import { fail } from "../lib/shared";
import { compareMeetings } from "../lib/transcript-comparison";

export function registerComparisonCommands(program: Command): void {
    program
        .command("diff <left> <right>")
        .description("Compare suggested transcripts of two copies on the same saved source")
        .option(
            "--reference <meeting-or-levels.json>",
            "compare supported names with another copy or an ordered array of { i, level }"
        )
        .option("--json", "include both readings of every source line and reference diagnostics")
        .action(async (left: string, right: string, opts: { reference?: string; json?: boolean }) => {
            try {
                const result = await compareMeetings({
                    store: new MeetingStore(),
                    config: await new MeetingsConfigStore().read(),
                    left,
                    right,
                    reference: opts.reference,
                });
                if (opts.json) {
                    out.result(SafeJSON.stringify(result, null, 2));
                    return;
                }
                const { counts, lines } = result;
                const summary = [
                    `${counts.different} of ${counts.total} source lines differ, including ${counts.textChanges} wording changes.`,
                    `Supported names gained ${counts.gainedSupported}, lost ${counts.lostSupported}, changed ${counts.changedSupported}.`,
                ];
                if (result.reference) {
                    if ("warning" in result.reference) {
                        summary.push(result.reference.warning);
                    }
                    for (const side of ["left", "right"] as const) {
                        const check = result.reference[side];
                        summary.push(
                            `${side} differs from the reference on ${check.disagree} of ${check.compared} comparable supported names.`
                        );
                    }
                }
                for (const line of lines.filter((l) => l.different).slice(0, 30)) {
                    const who = (rows: typeof line.left) =>
                        rows.map((r) => `${escapeTerminalControls(r.speaker)} (${r.band})`).join(" / ") || "removed";
                    summary.push(
                        `L${line.index + 1} ${line.fromSec === null ? "?" : formatClock(line.fromSec)}  ${who(line.left)} → ${who(line.right)}`
                    );
                }
                if (counts.different > 30) {
                    summary.push("Showing the first 30 differences. Use --json for all lines.");
                }
                out.result(summary.join("\n"));
            } catch (error) {
                fail(error);
            }
        });
}
