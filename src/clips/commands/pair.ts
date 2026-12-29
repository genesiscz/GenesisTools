import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import { movieOf, proposeForMovie } from "../lib/clip-proposals";
import { readFacts } from "../lib/facts";
import { pairMovies } from "../lib/pair";
import { explainClip } from "../lib/tune";

/** What two clips of one moment make possible. */
const TOGETHER = ["two-sides", "call-split", "everyone-reacts"];

/** Why nothing of it is proposed, one sentence for each reason. */
async function whyNothing(movie: string): Promise<string[]> {
    const reports = (await explainClip(movie)).filter(({ effect }) => TOGETHER.includes(effect));
    return [...new Set(reports.map(({ title, why }) => `${title}: ${why}`))];
}

export function registerPairCommand(program: Command): void {
    program
        .command("pair <movie> <other> [more...]")
        .description(
            "clips of one moment from two or more streamers: line them up, then propose cuts, a split or everyone's reaction"
        )
        .option("--json", "print the pair and its proposal as JSON")
        .action(async (value: string, otherValue: string, moreValues: string[], flags: { json?: boolean }) => {
            const movie = movieOf(value);
            const other = movieOf(otherValue);
            const more = moreValues.map(movieOf);

            if (new Set([movie, other, ...more]).size !== more.length + 2) {
                throw new Error("Give different clips");
            }

            const pair = await withInterrupt((signal) => pairMovies({ movie, other, more, signal }), {
                handleTermination: true,
            });
            const scanned = readFacts(movie) !== undefined;
            const proposal = scanned
                ? (await proposeForMovie(movie)).proposals.find((item) => TOGETHER.includes(item.effect))
                : undefined;
            const why = proposal
                ? []
                : scanned
                  ? await whyNothing(movie)
                  : [`Nobody looked at this clip yet. Run: ${toolCommand("clips scan")} ${value}`];

            if (flags.json || isQuietOutput("text")) {
                out.result({ pair, proposal: proposal ?? null, why });
                return;
            }

            const place = `${Math.abs(pair.offsetSec).toFixed(2)} s ${pair.offsetSec < 0 ? "later" : "earlier"}`;
            out.println(`The other clip starts ${place}, found by ${pair.by} (match ${pair.score.toFixed(2)}).`);

            if (proposal) {
                out.println(`${proposal.id} (${proposal.state}): ${proposal.reason}`);
                return;
            }

            out.println(scanned ? "The clips are lined up, and nothing new fits:" : why[0]);

            for (const reason of scanned ? why : []) {
                out.println(`  ${reason}`);
            }
        });
}
