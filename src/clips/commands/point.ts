import { suggestCommand } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import { movieOf } from "../lib/clip-proposals";
import { forgetTracked, parseClick, trackThing } from "../lib/tracked";

interface PointFlags {
    at?: string;
    size?: string;
    for?: string;
    forget?: boolean;
    json?: boolean;
}

function numberIn(flag: string, value: string | undefined, min: number, max: number): number | undefined {
    if (value === undefined) {
        return undefined;
    }

    const number = Number(value);

    if (!(number >= min && number <= max)) {
        throw new Error(`${flag} "${value}" is not a number from ${min} to ${max}`);
    }

    return number;
}

export function registerPointCommand(program: Command): void {
    program
        .command("point <clip>")
        .description("point at a thing in a clip: it is followed from there, and an arrow or a circle can go with it")
        .option("--at <x,y,sec>", "the middle of the thing: x and y from 0 to 1 of the picture, and the second")
        .option("--size <share>", "how high the thing is, as a share of the picture's height", "0.12")
        .option("--for <seconds>", "follow it for at most this long", "4")
        .option("--forget", "forget every thing that was pointed at in this clip")
        .option("--json", "print the answer as JSON")
        .action(async (value: string, flags: PointFlags) => {
            const movie = movieOf(value);
            const quiet = flags.json || isQuietOutput("text");

            if (flags.forget && flags.at !== undefined) {
                throw new Error("--forget removes every thing, so it takes no --at. Run them one after the other");
            }

            if (flags.forget) {
                const forgotten = forgetTracked(movie);

                if (quiet) {
                    out.result({ forgotten });
                    return;
                }

                out.println(`${forgotten} forgotten`);
                return;
            }

            if (!flags.at) {
                throw new Error(
                    `Say where the thing is. ${suggestCommand("tools clips", { add: ["--at", "0.42,0.61,12.5"] })}`
                );
            }

            const click = {
                ...parseClick(flags.at),
                size: numberIn("--size", flags.size, 0.02, 0.9),
                forSec: numberIn("--for", flags.for, 0.5, 60),
            };
            const tracked = await withInterrupt((signal) => trackThing(movie, click, { signal }), {
                handleTermination: true,
            });

            if (quiet) {
                out.result(tracked);
                return;
            }

            out.println(
                `Followed from ${tracked.fromSec.toFixed(1)} to ${tracked.toSec.toFixed(1)} s (${tracked.keys.length} places, certainty ${Math.round(tracked.score * 100)}%). Next: ${toolCommand("clips propose")} ${value}`
            );
        });
}
