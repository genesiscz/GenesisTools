import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { ui } from "@genesiscz/utils/cli/ui";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { MEETING_SOURCE_IDS } from "@genesiscz/utils/meetings/sources";
import { localTime } from "@genesiscz/utils/transcribe/render";
import type { Command } from "commander";
import { fail, TOOL } from "../lib/shared";
import { watchOnce } from "../lib/watch";
import { recordingAutostart, runWatcher } from "../lib/watcher";

export { claimWatcher } from "../lib/watcher";

async function watch(opts: { once?: boolean }): Promise<void> {
    const store = new MeetingStore();

    try {
        if (opts.once) {
            ui.info(await watchOnce(store));
            return;
        }

        await runWatcher(store);
    } catch (err) {
        fail(err);
    }
}

const MODES = ["on", "off", "status"] as const;

async function autostart(mode: string | undefined, opts: { source?: string | true }): Promise<void> {
    const picked = await pickEnumFlag({
        tool: TOOL,
        given: mode,
        fallback: "status",
        values: MODES,
        flag: "<mode>",
        subcommand: ["autostart"],
    });

    if (!picked) {
        return;
    }

    const source = await pickEnumFlag({
        tool: TOOL,
        given: opts.source,
        values: MEETING_SOURCE_IDS,
        flag: "--source",
        subcommand: ["autostart", picked],
    });

    if (source === null) {
        return;
    }

    try {
        const { sources, running, lastFailure } = await recordingAutostart({ mode: picked, source });
        const states = sources.map(({ id, label, enabled }) => `${label} (${id}) ${enabled ? "on" : "off"}`);
        ui.ok(`Recording starts with: ${states.join(", ")}. Watcher: ${running ? "running" : "not running"}.`);
        if (lastFailure) {
            ui.warn(
                `Last recording failure at ${localTime(lastFailure.at)} · ${lastFailure.meeting}: ${lastFailure.problem}\nRun: ${lastFailure.fix}\nNotification delivery: ${lastFailure.confirmed ? "confirmed" : "unconfirmed"}.`
            );
        }
    } catch (err) {
        fail(err);
    }
}

export function registerWatchCommands(program: Command): void {
    program
        .command("watch")
        .description(
            "Start and stop the recording with the meetings its sources see (runs in the background when autostart is on)"
        )
        .option("--once", "look once and print what it did")
        .action(watch);

    program
        .command("autostart")
        .argument("[mode]", "on | off | status")
        .option(
            "--source [id]",
            `what starts a recording: ${MEETING_SOURCE_IDS.join(" | ")} (recorder: a call in Teams or Google Meet, without another app; default wisprflow)`
        )
        .description("Record whenever a source sees a meeting run (default off)")
        .action(autostart);
}
