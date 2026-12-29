import { suggestEnumFlag } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { streamTitle } from "../lib/stream-title";
import { watchedStreamers } from "../lib/streamer-memory";
import { type TickRow, tick } from "../lib/tick";
import { LIVE_TICK } from "../lib/tick-live";
import { AFTER_STREAM, type AfterStream } from "../lib/watch";
import { slugNamed, watchStreamer } from "../lib/watch-change";

interface WatchFlags {
    after?: string;
    count?: string;
    off?: boolean;
    json?: boolean;
}

const WHAT: Record<AfterStream, (count: number) => string> = {
    nothing: () => "his recordings are listed, and nothing else happens",
    find: () => "the moments of each stream are found",
    prepare: (count) => `${count} clips of each stream`,
};
const STATES: Record<TickRow["state"], string> = {
    new: "now in the line",
    waits: "in the line",
    done: "made or stopped before",
    nothing: "",
};

function afterOf(value: string | undefined): AfterStream | undefined | null {
    const known = AFTER_STREAM.find((item) => item === value);

    if (value !== undefined && !known) {
        out.log.error(suggestEnumFlag("tools clips watch", "--after", AFTER_STREAM));
        process.exitCode = 1;
        return null;
    }

    return known;
}

async function watch(streamer: string | undefined, flags: WatchFlags): Promise<void> {
    const after = afterOf(flags.after);

    if (after === null) {
        return;
    }

    if (streamer) {
        const count = flags.count === undefined ? undefined : Number(flags.count);

        if (count !== undefined && !(Number.isInteger(count) && count >= 1 && count <= 20)) {
            throw new Error(`--count "${flags.count}" is not a whole number from 1 to 20`);
        }

        const change = { after: after ?? (count === undefined ? undefined : ("prepare" as const)), count };
        await watchStreamer(await slugNamed(streamer), { ...change, watched: !flags.off }, LIVE_TICK);
    } else if (after || flags.count || flags.off) {
        throw new Error(`Name the streamer: ${toolCommand("clips watch")} <streamer> --after prepare --count 5`);
    }

    const all = watchedStreamers();

    if (flags.json || isQuietOutput("text")) {
        out.result(all.map(({ slug, watch: now }) => ({ slug, ...now })));
        return;
    }

    if (all.length === 0) {
        out.println(
            `You watch nobody. Watch somebody: ${toolCommand("clips watch")} <streamer> --after prepare --count 5`
        );
        return;
    }

    for (const { slug, watch: now } of all) {
        out.println(`${slug}: ${WHAT[now.after](now.count)}`);
    }
}

async function runTick(flags: { dry?: boolean; json?: boolean }): Promise<void> {
    const answer = await withInterrupt((signal) => tick({ deps: LIVE_TICK, dry: flags.dry, signal }), {
        handleTermination: true,
    });

    if (flags.json || isQuietOutput("text")) {
        out.result(answer);
        return;
    }

    if (answer.held) {
        out.println(`${answer.held} Nobody looked for new recordings.`);
        return;
    }

    const table = createBoxTable(["STREAMER", "RECORDING", "DOES", "STATE", "WHY"]);

    for (const { streamer, title, does, count, state, why } of answer.rows) {
        const what = does === "prepare" ? `${count} clips` : does === "find" ? "moments" : "-";
        table.push([
            streamer,
            streamTitle(title).slice(0, 50),
            what,
            flags.dry && state === "new" ? "would start" : STATES[state],
            why,
        ]);
    }

    out.println(answer.rows.length > 0 ? table.toString() : "You watch nobody, so there is nothing to look for.");

    if (answer.started) {
        out.println("Work can go on now, so the clips service runs.");
    }
}

export function registerWatchCommands(program: Command): void {
    program
        .command("watch [streamer]")
        .description("say what happens by itself when a stream ends, or list whom you watch")
        .option("--after <what>", `${AFTER_STREAM.join(", ")}: only list it, find its moments, or make clips`)
        .option("--count <n>", "so many clips of each stream (with --after prepare)")
        .option("--off", "watch this streamer no more")
        .option("--json", "print as JSON")
        .action(watch);

    program
        .command("tick")
        .description(
            `look for new recordings and go on with waiting work; ${toolCommand("daemon")} runs it every 15 minutes`
        )
        .option("--dry", "only show what would happen with each recording, and change nothing")
        .option("--json", "print as JSON")
        .action(runTick);
}
