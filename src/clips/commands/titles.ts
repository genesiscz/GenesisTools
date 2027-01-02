import { basename } from "node:path";
import { startedHere } from "@genesiscz/utils/ai/consent/started-here";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { refuseWithoutPerson } from "@genesiscz/utils/cli/person";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import { CLIP_PLATFORMS, readChannels } from "../lib/channels";
import { clipOfMovie, readClip } from "../lib/clip";
import { movieOf } from "../lib/clip-proposals";
import { readFacts } from "../lib/facts";
import { postCaption } from "../lib/post-caption";
import { findChannel } from "../lib/publishing";
import type { Platform } from "../lib/rules-check";
import { makeTitles, sendsOf, type TitlesFile } from "../lib/titles";
import { openTitleDoor, saveTitleAccount } from "../lib/titles-door";

interface TitleFlags {
    again?: boolean;
    account?: string;
    saveAccount?: string;
    json?: boolean;
}

const quiet = (flags: { json?: boolean }) => Boolean(flags.json) || isQuietOutput("text");

function durationOf(movie: string, clipDurationSec: number | undefined): number {
    const duration = clipDurationSec ?? readFacts(movie)?.durationSec;

    if (!duration) {
        throw new Error(`The length of ${movie} is not known. Scan it first: ${toolCommand("clips scan")} ${movie}`);
    }

    return duration;
}

function print(file: TitlesFile, saved: boolean): void {
    const names = (unheard: string[]) =>
        unheard.length ? `  [check the name ${unheard.join(", ")}: no line holds it]` : "";

    for (const [index, hook] of file.hooks.entries()) {
        out.println(`hook ${index + 1}  ${hook.text}  (line ${hook.lines.join(", ")})${names(hook.unheardNames)}`);
    }

    if (file.title) {
        out.println(
            `title   ${file.title.text}  (line ${file.title.lines.join(", ")})${names(file.title.unheardNames)}`
        );
    }

    for (const item of file.leftOut) {
        out.println(`left out: "${item.text}" ${item.why}`);
    }

    out.println(
        saved
            ? `\nSaved answer of ${file.askedAt.slice(0, 16)} (${file.model}). --again asks anew.`
            : `\n${file.model}, ${file.effort} effort, ${file.calls} call(s), ${(file.durationMs / 1000).toFixed(1)} s`
    );
}

export function registerTitleCommands(program: Command): void {
    program
        .command("titles [clip]")
        .description("three hooks and a title from Claude Sonnet, on a subscription account only")
        .option("--again", "ask again although an answer is saved")
        .option("--account <name>", "the Claude subscription account for this run")
        .option("--save-account <name>", "remember the account for later runs")
        .option("--json", "print as JSON")
        .action(async (value: string | undefined, flags: TitleFlags) => {
            if (flags.saveAccount) {
                // It is the person's word about which account clips may use.
                if (refuseWithoutPerson("Saving the account for clips")) {
                    return;
                }

                await saveTitleAccount(flags.saveAccount);
                out.println("Saved the account for clips titles.");

                if (!value) {
                    return;
                }
            }

            if (!value) {
                throw new Error(`Name the clip: ${toolCommand("clips titles")} <clip id | movie>`);
            }

            const movie = movieOf(value);
            const clip = clipOfMovie(movie) ?? null;
            const { file, saved } = await withInterrupt(
                (signal) =>
                    makeTitles({
                        movie,
                        clip,
                        durationSec: durationOf(movie, clip?.durationSec),
                        again: flags.again,
                        door: (first) =>
                            openTitleDoor({
                                use: "titles",
                                purpose: `Titles for the clip "${clip?.title ?? basename(movie)}".`,
                                sends: sendsOf(first),
                                counted: null,
                                startedBy: startedHere(),
                                account: flags.account,
                                signal,
                                onWait: (say) => out.log.info(say),
                            }),
                        signal,
                    }),
                { handleTermination: true }
            );

            if (quiet(flags)) {
                out.result(file);
                return;
            }

            print(file, saved);
        });

    program
        .command("caption <clip>")
        .description("the text to copy under the video: title, credit, and the programme's tags and hashtags")
        .requiredOption("--channel <id>", "the channel it goes to")
        .option("--platform <platform>", "only the tags of this platform")
        .option("--json", "print as JSON")
        .action(async (clipId: string, flags: { channel: string; platform?: string; json?: boolean }) => {
            const platform = CLIP_PLATFORMS.find((item): item is Platform => item === flags.platform) ?? null;

            if (flags.platform && !platform) {
                throw new Error(`--platform "${flags.platform}" is not one of ${CLIP_PLATFORMS.join(", ")}`);
            }

            const result = await postCaption({
                clip: readClip(clipId),
                channel: findChannel(readChannels(), flags.channel),
                platform,
            });

            if (quiet(flags)) {
                out.result(result);
                return;
            }

            out.println(result.caption);

            for (const note of result.notes) {
                out.log.warn(note);
            }
        });
}
