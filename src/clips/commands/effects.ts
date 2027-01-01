import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { changeByFlags, effectRows } from "../lib/effect-rows";

interface EffectFlags {
    on?: boolean;
    off?: boolean;
    always?: boolean;
    reset?: boolean;
    streamer?: string;
    json?: boolean;
}

export function registerEffectsCommand(program: Command): void {
    program
        .command("effects [effect]")
        .description("the effects of the director: which are on, and what your drops taught it about a streamer")
        .option("--on", "switch the effect on, so it comes where it fits; this also takes --always back")
        .option("--off", "switch the effect off for every clip")
        .option("--always", "put the effect into every clip, at its best place, also where it would not come by itself")
        .option("--streamer <slug>", "also show what was learned for this streamer")
        .option("--reset", "forget what was learned for the streamer, for one effect or for all")
        .option("--json", "print the effects as JSON")
        .action((id: string | undefined, flags: EffectFlags) => {
            changeByFlags(id, flags);
            const rows = effectRows(flags.streamer).filter((row) => !id || row.id === id);

            if (flags.json || isQuietOutput("text")) {
                out.result(rows);
                return;
            }

            const table = createBoxTable([
                "EFFECT",
                "STATE",
                ...(flags.streamer ? ["ACCEPTED", "DROPPED"] : []),
                "WHAT",
            ]);

            for (const row of rows) {
                const learned = row.learned
                    ? [String(row.learned.accepted), `${row.learned.dropped} (${row.learned.droppedInARow} in a row)`]
                    : [];
                table.push([
                    row.id,
                    !row.on
                        ? row.offAtFirst
                            ? "off (switch it on with --on)"
                            : "off"
                        : row.silent
                          ? "silent for this streamer"
                          : row.comes === "always"
                            ? "in every clip"
                            : "on",
                    ...learned,
                    row.about,
                ]);
            }

            out.println(table.toString());
        });
}
