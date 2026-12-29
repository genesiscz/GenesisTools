import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatTimecode } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { type Answered, acceptProposals, dropProposals, movieOf, proposeAndGuard } from "../lib/clip-proposals";
import type { ProposalsFile } from "../lib/proposals";

interface JsonFlag {
    json?: boolean;
}

function printProposals(file: ProposalsFile): void {
    if (file.proposals.length === 0) {
        out.println("No proposal: the scan found no face, no reaction and no words to work with.");
        return;
    }

    const table = createBoxTable(["PROPOSAL", "AT", "SIZE", "SCORE", "STATE", "WHY"]);

    for (const item of file.proposals) {
        const kind = item.ops.length === 0 ? "warning" : item.size;
        table.push([item.id, formatTimecode(item.atSec), kind, item.score.toFixed(2), item.state, item.reason]);

        for (const variant of item.variants ?? []) {
            const chosen = item.state === "accepted" && variant.id === item.variant ? "accepted" : "";
            table.push([`${item.id}:${variant.id}`, "", "version", "", chosen, variant.reason]);
        }
    }

    out.println(table.toString());
}

function printAnswer(answer: Answered, state: "accepted" | "dropped", flags: JsonFlag): void {
    if (flags.json || isQuietOutput("text")) {
        out.result(answer);
        return;
    }

    const names = (items: Answered["changed"]) => items.map((item) => item.id).join(", ");

    if (answer.changed.length > 0) {
        out.println(`${state === "accepted" ? "In the edit" : "Dropped"}: ${names(answer.changed)}`);
    }

    if (answer.unchanged.length > 0) {
        out.println(`Already ${state}: ${names(answer.unchanged)}`);
    }

    for (const warning of answer.warnings) {
        out.println(warning);
    }

    const open = answer.file.proposals.filter((item) => item.state === "proposed").length;
    out.println(`${open} still open`);
}

export function registerProposalCommands(program: Command): void {
    program
        .command("propose <movie>")
        .description("what the director would do with a clip, with a reason for each proposal")
        .option("--json", "print the proposals file as JSON")
        .action(async (value: string, flags: JsonFlag) => {
            const file = await proposeAndGuard(movieOf(value));

            if (flags.json || isQuietOutput("text")) {
                out.result(file);
                return;
            }

            printProposals(file);
        });

    program
        .command("accept <movie> <proposal...>")
        .description(
            `write proposals into the clip's edit, as one change that \`${toolCommand("recorder undo")}\` takes back; <id>:<version> takes one version, and another one later replaces it`
        )
        .option("--json", "print the answer as JSON")
        .action(async (value: string, ids: string[], flags: JsonFlag) => {
            printAnswer(await acceptProposals(movieOf(value), ids), "accepted", flags);
        });

    program
        .command("drop <movie> <proposal...>")
        .description("put proposals aside; five drops of one effect in a row silence it for that streamer")
        .option("--json", "print the answer as JSON")
        .action(async (value: string, ids: string[], flags: JsonFlag) => {
            printAnswer(await dropProposals(movieOf(value), ids), "dropped", flags);
        });
}
