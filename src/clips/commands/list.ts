import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { formatDuration } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { listClips } from "../lib/clip";
import { nameOf } from "../lib/clip-name";

export function registerListCommand(program: Command): void {
    program
        .command("list")
        .description("the clips that were cut, newest first")
        .option("--json", "print the clips as JSON")
        .action((options: { json?: boolean }) => {
            const clips = listClips();

            if (options.json || isQuietOutput("text")) {
                out.result(clips.map((clip) => ({ ...clip, name: nameOf(clip) })));
                return;
            }

            const table = createBoxTable(["CLIP", "STREAMER", "LENGTH", "NAME"]);

            for (const clip of clips) {
                table.push([clip.id, clip.streamer ?? "", formatDuration(clip.durationSec, "s", "hms"), nameOf(clip)]);
            }

            out.println(table.toString());
        });
}
