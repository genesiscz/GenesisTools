import { startedHere } from "@genesiscz/utils/ai/consent/started-here";
import { isInteractive, suggestCommand } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { formatTimecode } from "@genesiscz/utils/format";
import { logger, out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { hearAgain, hearQuestion } from "../lib/caption-hear";
import { savedClip } from "../lib/cut";
import { ensureRecording } from "../lib/range-candidate";
import { planReading, type ReadingPlan, readMoments, wordsOfRecording } from "../lib/reader/read-moments";
import type { Reading } from "../lib/reader/reader";
import type { NoTrack, RecordingTrack } from "../lib/reader/recording-track";
import { scanMovie } from "../lib/scan";
import { sendsOf } from "../lib/titles";
import { openTitleDoor } from "../lib/titles-door";

interface WordsFlags {
    json?: boolean;
}

interface ReadFlags {
    dryRun?: boolean;
    yes?: boolean;
    account?: string;
    json?: boolean;
}

async function wordsOf(url: string, signal: AbortSignal): Promise<{ vodId: string; track: RecordingTrack | NoTrack }> {
    const vodId = await ensureRecording(url, signal);
    return { vodId, track: await wordsOfRecording(vodId, { search: true, signal }) };
}

/** A person answers in a terminal; elsewhere only --yes says it, because it uses up his plan. */
async function mayRead(plan: ReadingPlan, { yes }: ReadFlags): Promise<boolean> {
    if (yes || plan.isDone) {
        return true;
    }

    if (isInteractive()) {
        return (await p.confirm({ message: `${plan.say}. Start it?`, initialValue: false })) === true;
    }

    logger.error(`${plan.say}. It does not start without a yes.`);
    logger.info(suggestCommand("tools clips", { add: ["--yes"] }));
    process.exitCode = 1;
    return false;
}

function printReading({ moments, pieces, calls, costUsd }: Reading): void {
    const table = createBoxTable(["AT", "LENGTH", "SCORE", "WHY", "SAID"]);

    for (const { fromSec, toSec, score, why, quote, parts } of moments ?? []) {
        const length = `${Math.round(toSec - fromSec)} s${parts.length > 0 ? `, told in ${parts.length} parts` : ""}`;
        table.push([formatTimecode(fromSec), length, String(score), why, quote]);
    }

    out.println(table.toString());
    const thrown = pieces.reduce((sum, piece) => sum + piece.thrown.length, 0);
    const price = costUsd === null ? "" : `, $${costUsd.toFixed(2)} of the plan`;
    out.println(`${pieces.length} pieces in ${calls} calls${price}. ${thrown} answers did not pass the check.`);
}

/** Only a person's yes starts the model of this Mac. */
async function hear(id: string, { yes, json }: { yes?: boolean; json?: boolean }): Promise<void> {
    const clip = savedClip(id);

    if (!clip) {
        throw new Error(`No clip ${id}`);
    }

    const question = hearQuestion(clip.durationSec);
    let start = yes === true;

    if (!start && isInteractive()) {
        start = (await p.confirm({ message: `${question}. Start it?`, initialValue: false })) === true;
    }

    if (!start) {
        logger.error(`${question}. It does not start without a yes.`);
        logger.info(suggestCommand("tools clips", { add: ["--yes"] }));
        process.exitCode = 1;
        return;
    }

    const heard = await hearAgain({ movie: clip.movie, durationSec: clip.durationSec, language: clip.language });
    await scanMovie({ movie: clip.movie });

    if (json || isQuietOutput("text")) {
        out.result(heard);
        return;
    }

    const took = {
        mended: `${heard.mended} broken words of the captions are repaired. Read them, then accept the captions again.`,
        heard: "The captions have the words that this Mac heard now. Read them, then accept the captions again.",
        site: "The words of the site are better, so the captions keep them.",
    }[heard.taken];
    out.println(
        `${took}\nBroken words: ${heard.siteBroken} from the site, ${heard.heardBroken} heard. The other words are at ${heard.keptAt}`
    );
}

export function registerWordCommands(program: Command): void {
    program
        .command("hear <clip>")
        .description("hear a clip again with the model of this Mac, when the captions of the site lost letters")
        .option("--yes", "start without asking")
        .option("--json", "print which words were taken as JSON")
        .action(hear);

    program
        .command("words <recording>")
        .description(
            "the words of a whole recording, from where they are free: captions, a transcript, or its upload on YouTube"
        )
        .option("--json", "print the lines with their seconds as JSON")
        .action(async (url: string, flags: WordsFlags) => {
            const { track } = await withInterrupt((signal) => wordsOf(url, signal), { handleTermination: true });

            if (flags.json || isQuietOutput("text")) {
                out.result(track);
                return;
            }

            if (track.from === null) {
                out.println(track.say);
                return;
            }

            for (const { fromSec, text } of track.lines.filter((line) => line.text)) {
                out.println(`${formatTimecode(fromSec)}  ${text}`);
            }

            out.println(`${track.lines.length} lines from ${track.say}`);
        });

    program
        .command("read <recording>")
        .description(
            "let Claude read the words of a recording and choose the moments that a stranger understands (subscription)"
        )
        .option("--account <name>", "the Claude subscription account")
        .option("--dry-run", "only say how much there is to read")
        .option("--yes", "start without asking")
        .option("--json", "print the moments (with --dry-run the plan) as JSON")
        .action(async (url: string, flags: ReadFlags) => {
            await withInterrupt(
                async (signal) => {
                    const { vodId, track } = await wordsOf(url, signal);

                    if (track.from === null) {
                        throw new Error(track.say);
                    }

                    const plan = planReading(vodId, track);

                    if (flags.dryRun) {
                        if (flags.json || isQuietOutput("text")) {
                            out.result(plan);
                        } else {
                            out.println(`${plan.say}.`);
                        }

                        return;
                    }

                    if (!(await mayRead(plan, flags))) {
                        return;
                    }

                    const { reading } = await readMoments({
                        ...{ vodId, track, signal },
                        door: (first) =>
                            openTitleDoor({
                                use: "read",
                                purpose: `It reads the words of "${url}" and chooses the moments.`,
                                sends: sendsOf(first),
                                counted: plan.inputTokens + plan.outputTokens,
                                startedBy: startedHere(),
                                account: flags.account,
                                signal,
                                onWait: (say) => out.log.info(say),
                            }),
                        onProgress: (_share, say) => out.log.info(say),
                    });

                    if (flags.json || isQuietOutput("text")) {
                        out.result(reading);
                        return;
                    }

                    printReading(reading);
                },
                { handleTermination: true }
            );
        });
}
