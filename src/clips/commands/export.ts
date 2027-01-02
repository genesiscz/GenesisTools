import { resolve } from "node:path";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import { finishClip } from "../lib/agent/finish";
import { AUDIENCES } from "../lib/audience/levels";
import { CLIP_PLATFORMS } from "../lib/channels";
import { clipOfMovie } from "../lib/clip";
import { movieOf } from "../lib/clip-proposals";
import { dangerOfClip } from "../lib/danger";
import { EXPORT_LOUDNESS } from "../lib/export-loudness";

interface ExportFlags {
    to?: string;
    name?: string;
    channel?: string;
    platform?: string | boolean;
    level?: string | boolean;
    loudness?: string | boolean;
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
        .option("--platform [name]", `the site that it goes to (${CLIP_PLATFORMS.join(", ")})`)
        .option("--level [id]", `who watches there: a stricter version, and the clip stays (${AUDIENCES.join(", ")})`)
        .option("--loudness [mode]", `as loud as the apps play it, or as it is (${EXPORT_LOUDNESS.join(", ")})`)
        .option("--replace", "write over a file with this name")
        .option("--json", "print the answer as JSON")
        .action(async (value: string, { to, level, platform, loudness, json, ...flags }: ExportFlags) => {
            const at = { tool: toolCommand("clips"), subcommand: ["export", value] };
            const site = await pickEnumFlag({ ...at, flag: "--platform", given: platform, values: CLIP_PLATFORMS });

            if (site === null) {
                return;
            }

            const audience = await pickEnumFlag({ ...at, flag: "--level", given: level, values: AUDIENCES });

            if (audience === null) {
                return;
            }

            const sound = await pickEnumFlag({ ...at, flag: "--loudness", given: loudness, values: EXPORT_LOUDNESS });

            if (sound === null) {
                return;
            }

            const clip = clipOfMovie(movieOf(value));

            if (!clip) {
                throw new Error(`No clip "${value}". "tools clips list" has them all.`);
            }

            await withInterrupt(async (signal) => {
                const made = await finishClip(clip, {
                    ...flags,
                    to: to && resolve(to),
                    platform: site,
                    audience,
                    loudness: sound,
                    signal,
                });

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
