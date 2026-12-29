import { resolve } from "node:path";
import { CHAT_SOURCE_IDS } from "@app/video/clips/types";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { parseTimecode } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import { loadAndRate } from "../lib/chat-rate";
import { readRecording } from "../lib/recording";
import { vodKey, vodSourceOf } from "../lib/sites";
import { throughPauses } from "../lib/through-pauses";

const seconds = (flag: string, value: string | undefined): number | undefined => {
    const sec = value === undefined ? undefined : parseTimecode(value);

    if (sec === null) {
        throw new Error(`${flag} "${value}" is not a time such as 1:02:03`);
    }

    return sec;
};

interface ChatFlags {
    from?: string;
    to?: string;
    source?: string;
    chatFile?: string;
    json?: boolean;
}

export function registerChatCommand(program: Command): void {
    program
        .command("chat <url>")
        .description(
            "load the chat of a recording and rate its moments again; find and prepare start this in the background"
        )
        .option("--from <time>", "only from this time of the recording, with the hour before it")
        .option("--to <time>", "only up to this time")
        .option(
            "--source [id]",
            `where the chat comes from (${CHAT_SOURCE_IDS.join(", ")}; default: the fastest that fits)`
        )
        .option("--chat-file <file>", "a saved chat or a TwitchDownloader JSON file to read instead")
        .option("--json", "print the candidates file as JSON")
        .action(async (url: string, flags: ChatFlags) => {
            const range = { fromSec: seconds("--from", flags.from), toSec: seconds("--to", flags.to) };
            const prefer = await pickEnumFlag({
                tool: toolCommand("clips"),
                subcommand: ["chat", url],
                flag: "--source",
                given: flags.source,
                values: CHAT_SOURCE_IDS,
            });

            if (prefer === null) {
                return;
            }

            const chatFile = flags.chatFile ? resolve(flags.chatFile) : undefined;
            const load = (signal: AbortSignal) => loadAndRate({ url, ...range, from: prefer, chatFile, signal });
            // The chat of a stream that runs now is written down as it comes. With a hole it would pass for the whole one.
            const mayStop = () => readRecording(vodKey(vodSourceOf(url)))?.live !== true;
            const file = await withInterrupt((signal) => throughPauses(load, { signal, mayStop }), {
                handleTermination: true,
            });

            if (flags.json || isQuietOutput("text")) {
                out.result(file);
                return;
            }

            out.println(`The chat is loaded. ${file.candidates.length} moments: ${toolCommand("clips find")} ${url}`);
        });
}
