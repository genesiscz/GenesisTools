import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import { actorHere } from "../lib/clip-decision";
import type { JudgeAnswer } from "../lib/studio/writer/judge";
import { judgeStudioVideo, writeVideo } from "../lib/studio/writer/run";
import type { WriteAnswer } from "../lib/studio/writer/write";

const ASK_VAULT = "open the vault window again although it was refused today; only for a person";

/** An agent cannot raise the window again: the flag counts from a person only. */
const askVaultFrom = (flag: boolean | undefined) => Boolean(flag) && actorHere().kind === "person";

const usedLine = ({ calls, seconds, inputTokens, outputTokens, model, account }: WriteAnswer["used"]) =>
    `${calls} call(s) to ${model} on ${account}: ${inputTokens} tokens in, ${outputTokens} out, ${seconds} s`;

function writeLines(answer: WriteAnswer): string[] {
    return [
        ...answer.sentences.flatMap(({ id, say, drawings, faults }) => [
            `${id}  ${say}  [${drawings.join(", ")}]`,
            ...faults.map((why) => `      ! ${why}`),
        ]),
        "",
        `About ${answer.seconds} s, ${answer.facts} facts from ${new Set(answer.sources.map(({ site }) => site)).size} site(s).`,
        ...(answer.unproved.length > 0
            ? ["Wanted to say and could not prove:", ...answer.unproved.map((line) => `  - ${line}`)]
            : []),
        ...answer.faults.map((line) => `Form: ${line}`),
        usedLine(answer.used),
        `Next: ${toolCommand("clips studio judge")} ${answer.video}`,
    ];
}

function judgeLines({ sentences, used, video }: JudgeAnswer): string[] {
    return [
        ...sentences.flatMap(({ scene, say, grade, words, why }) => [
            `${scene}  ${grade}  ${say}`,
            ...(grade === "says-it" ? [] : [`      ${why}${words ? ` The page: "${words}"` : ""}`]),
        ]),
        usedLine(used),
        `A yes of a person is still needed for each sentence: ${toolCommand("clips studio check")} ${video} --ask`,
    ];
}

export function registerWriter(studio: Command): void {
    studio
        .command("write <video>")
        .description("from the question to a script: pages, facts with their quotes, sentences and drawings")
        .option("--language <code>", "cs, sk or en; else the language of the video")
        .option("--notes <text>", "what the writer should keep in mind")
        .option("--again", "write the script anew; the pages and the facts stay")
        .option("--brave", "search with Brave too; its key may charge for each search")
        .option("--ask-vault", ASK_VAULT)
        .option("--json", "print as JSON")
        .action(
            async (
                videoId: string,
                flags: {
                    language?: string;
                    notes?: string;
                    again?: boolean;
                    brave?: boolean;
                    askVault?: boolean;
                    json?: boolean;
                }
            ) => {
                const json = Boolean(flags.json) || isQuietOutput("text");
                const answer = await withInterrupt((signal) =>
                    writeVideo({
                        videoId,
                        ...flags,
                        askVault: askVaultFrom(flags.askVault),
                        signal,
                        onStep: (message) => {
                            if (!json) {
                                out.log.info(message);
                            }
                        },
                    })
                );

                if (json) {
                    out.result(answer);
                } else {
                    out.println(writeLines(answer).join("\n"));
                }
            }
        );

    studio
        .command("judge <video>")
        .description("a second look at every sentence: does the page say it? It only makes a sign stricter")
        .option("--again", "ask anew, also for sentences that were judged as they are")
        .option("--ask-vault", ASK_VAULT)
        .option("--json", "print as JSON")
        .action(async (videoId: string, flags: { again?: boolean; askVault?: boolean; json?: boolean }) => {
            const askVault = askVaultFrom(flags.askVault);
            const answer = await withInterrupt((signal) =>
                judgeStudioVideo({ videoId, again: flags.again, askVault, signal })
            );

            if (flags.json || isQuietOutput("text")) {
                out.result(answer);
            } else {
                out.println(judgeLines(answer).join("\n"));
            }
        });
}
