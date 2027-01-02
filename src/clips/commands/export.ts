import { resolve } from "node:path";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { out } from "@genesiscz/utils/logger";
import { type Command, Option } from "commander";
import { finishClip } from "../lib/agent/finish";
import { AUDIENCES, type Audience } from "../lib/audience/levels";
import { CLIP_PLATFORMS } from "../lib/channels";
import { clipOfMovie } from "../lib/clip";
import { movieOf } from "../lib/clip-proposals";
import { dangerOfClip } from "../lib/danger";
import { EXPORT_LOUDNESS, type ExportLoudness } from "../lib/export-loudness";
import type { Platform } from "../lib/rules-check";

interface ExportFlags {
    to?: string;
    name?: string;
    channel?: string;
    platform?: Platform;
    level?: Audience;
    loudness?: ExportLoudness;
    replace?: boolean;
    json?: boolean;
}

export function registerExportCommand(program: Command): void {
    program
        .command("export <clip>")
        .description(
            "make the finished movie of a clip in full size, with the text of its post beside it; nothing is posted"
        )
        .option("--to <folder>", "put the movie and its text into this folder; without it they stay with the clip")
        .option("--name <name>", "the name of the file in that folder, without its ending")
        .option("--channel <id>", "check the clip against the rules of this channel too")
        .addOption(new Option("--platform <name>", "the site that it goes to").choices(CLIP_PLATFORMS))
        .addOption(
            new Option("--level <id>", "who watches there: a stricter version, and the clip stays").choices(AUDIENCES)
        )
        .addOption(new Option("--loudness <mode>", "as loud as the apps play it, or as it is").choices(EXPORT_LOUDNESS))
        .option("--replace", "write over a file with this name")
        .option("--json", "print the answer as JSON")
        .action(async (value: string, { to, level, json, ...flags }: ExportFlags) => {
            const clip = clipOfMovie(movieOf(value));

            if (!clip) {
                throw new Error(`No clip "${value}". "tools clips list" has them all.`);
            }

            await withInterrupt(async (signal) => {
                const made = await finishClip(clip, { ...flags, to: to && resolve(to), audience: level, signal });

                if (json || isQuietOutput("text")) {
                    out.result(made);
                    return;
                }

                out.println(`${made.movie}\n${made.size}, ${made.seconds} s, made in ${made.renderSec} s`);

                const danger = dangerOfClip(clip)?.say;

                for (const line of [danger, made.lost, ...made.notes, ...(made.rules?.open ?? [])]) {
                    if (line) {
                        out.println(line);
                    }
                }
            });
        });
}
