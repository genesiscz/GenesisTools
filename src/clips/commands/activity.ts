import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { formatTimecode } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import pc from "picocolors";
import { type Activity, buildActivity, type Lane } from "../lib/activity";
import { CANDIDATE_STATE_WORDS } from "../lib/candidates";
import { SILENT_DB } from "../lib/find-score";

const BLOCKS = "▁▂▃▄▅▆▇█";
const LABEL_WIDTH = 12;
const MIN_GRAPH_WIDTH = 40;

/** The values squeezed (or stretched) to `width` columns, each column the highest of its values. */
export function resample(values: readonly (number | null)[], width: number): (number | null)[] {
    return Array.from({ length: width }, (_, column) => {
        const from = Math.floor((column * values.length) / width);
        const to = Math.max(from + 1, Math.floor(((column + 1) * values.length) / width));
        const known = values.slice(from, to).filter((value): value is number => value !== null);
        return known.length > 0 ? known.reduce((max, value) => Math.max(max, value), -Infinity) : null;
    });
}

/** One line of block characters; a column over the threshold is coloured, an unmeasured one is blank. */
export function blockLine(lane: Lane, width: number): string {
    const columns = resample(lane.values ?? [], width);
    const known = columns.filter((value): value is number => value !== null && value > SILENT_DB);
    // Loudness is in dB below full scale, so its floor is the quietest step and not zero.
    const low = lane.id === "loudness" ? known.reduce((min, value) => Math.min(min, value), 0) : 0;
    const high = known.reduce((max, value) => Math.max(max, value), low);

    return columns
        .map((value) => {
            if (value === null) {
                return " ";
            }

            const share = high > low ? Math.max(0, value - low) / (high - low) : 0;
            const block = BLOCKS[Math.min(BLOCKS.length - 1, Math.floor(share * BLOCKS.length))];
            return lane.threshold !== null && value >= lane.threshold ? pc.magenta(block) : block;
        })
        .join("");
}

/** The spike numbers under the column of their start; a number that would overlap an earlier one is left out. */
export function spikeLine(activity: Activity, width: number): string {
    const cells = new Array<string>(width).fill(" ");

    for (const spike of activity.spikes) {
        const label = String(spike.number);
        const at = Math.min(width - label.length, Math.floor((spike.fromSec / activity.vod.durationSec) * width));

        if (cells.slice(Math.max(0, at - 1), at + label.length + 1).every((cell) => cell === " ")) {
            cells.splice(at, label.length, ...label);
        }
    }

    return cells.join("").trimEnd();
}

function axisLine(durationSec: number, width: number): string {
    const parts = Math.max(1, Math.min(4, Math.floor(width / 16)));
    let line = "";

    for (let i = 0; i < parts; i++) {
        const column = Math.floor((i * width) / parts);
        line = `${line.padEnd(column)}${formatTimecode((i * durationSec) / parts)}`;
    }

    return line;
}

function printActivity(activity: Activity): void {
    const width = Math.max(MIN_GRAPH_WIDTH, (process.stdout.columns || 100) - LABEL_WIDTH);
    const pad = (label: string) => label.padEnd(LABEL_WIDTH);

    out.println(`${activity.vod.title} (${formatTimecode(activity.vod.durationSec)}, ${activity.stepSec} s a step)`);
    out.println(`${pad("")}${axisLine(activity.vod.durationSec, width)}`);

    for (const lane of activity.lanes) {
        if (lane.values) {
            const line = lane.threshold === null ? "" : `, spike from ${lane.threshold}`;
            const usual = lane.usual === null ? "" : `usual ${lane.usual}${line}`;
            out.println(`${pad(lane.label)}${blockLine(lane, width)}`);
            const about = [usual, lane.note].filter(Boolean).join("; ");

            if (about) {
                out.println(`${pad("")}${pc.dim(about)}`);
            }
        } else {
            out.println(`${pad(lane.label)}${pc.dim(`missing: ${lane.missing}`)}`);
        }
    }

    out.println(`${pad("Spikes")}${spikeLine(activity, width)}`);
    const table = createBoxTable(["#", "AT", "LENGTH", "STATE", "WHAT", "CANDIDATE"]);

    for (const spike of activity.spikes) {
        table.push([
            String(spike.number),
            formatTimecode(spike.fromSec),
            `${spike.toSec - spike.fromSec} s`,
            CANDIDATE_STATE_WORDS[spike.state],
            spike.summary,
            spike.id,
        ]);
    }

    out.println(table.toString());
}

export function registerActivityCommand(program: Command): void {
    program
        .command("activity <url>")
        .description("chat, loudness, clips and spikes over a whole Twitch, Kick or YouTube recording")
        .option("--json", "print the activity file as JSON")
        .action(async (url: string, flags: { json?: boolean }) => {
            const activity = await withInterrupt((signal) => buildActivity({ url, signal }), {
                handleTermination: true,
            });

            if (flags.json || isQuietOutput("text")) {
                out.result(activity);
                return;
            }

            printActivity(activity);
        });
}
