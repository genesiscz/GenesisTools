import { resolve } from "node:path";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { ui } from "@genesiscz/utils/cli/ui";
import { out } from "@genesiscz/utils/logger";
import type { CallFacts, CallReadingReason } from "@genesiscz/utils/meetings/call-reading";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import type { Command } from "commander";
import { type CallWindowReport, readCallWindow } from "../lib/own-recording/call-window-report";
import { MEETING_PLATFORMS } from "../lib/platforms";
import { fail } from "../lib/shared";

const REASONS: Record<CallReadingReason, string> = {
    "no-window": "the call has no window",
    covered: "other windows cover the call window",
    hidden: "the call window is minimized or on another Space",
    "read-failed": "the window could not be read",
    "partial-tree": "the window shows a call and not who speaks in it",
    "no-marker": "nobody is marked as speaking while the call is heard",
};

/** Another app wrote these words, so a terminal must show them and not obey them. */
const shown = (list: readonly string[]) => list.map(escapeTerminalControls).join(", ");
const names = (list: string[] | null, none: string) => (list === null ? "not read" : shown(list) || none);

export function factsLine(facts: CallFacts | null): string {
    if (!facts) {
        return "no call in the app's windows";
    }

    const reason = facts.reason ? ` (${REASONS[facts.reason]})` : "";
    return `speaking: ${names(facts.speaking, "nobody")}${reason} · muted: ${names(facts.muted, "nobody")} · in the call: ${names(facts.people, "nobody")}`;
}

function print(report: CallWindowReport): void {
    if (!report.platform) {
        ui.info(
            report.pid
                ? `Process ${report.pid} is no app of a known call platform.`
                : "No app of a known call platform uses the microphone now."
        );
        ui.dim(`Uses a microphone: ${shown(report.microphone) || "nothing"}`);
        return;
    }

    ui.dim(
        `${MEETING_PLATFORMS[report.platform].label} in ${escapeTerminalControls(report.app ?? "")} (pid ${report.pid}): ${report.windows.length} windows (${report.windows.join(", ") || "none"}), ${report.nodes} nodes read in ${report.ms} ms${report.cut ? `, cut by the ${report.cut} limit` : ""}`
    );

    if (report.changedClasses.length > 0) {
        ui.dim(
            `Class names that changed: ${report.changedClasses
                .map((one) => `${escapeTerminalControls(one.className)} (${one.changes})`)
                .join(", ")}`
        );
    }

    if (report.dump) {
        ui.ok(
            `Wrote the shape of the window, with every private word replaced: ${escapeTerminalControls(report.dump)}`
        );
    }
}

async function callWindow(opts: { dump?: string; seconds?: string; pid?: string; json?: boolean }): Promise<void> {
    try {
        const report = await withInterrupt((signal) =>
            readCallWindow({
                signal,
                ...(opts.dump ? { dump: resolve(opts.dump) } : {}),
                ...(opts.seconds ? { seconds: Number(opts.seconds) } : {}),
                ...(opts.pid ? { pid: Number(opts.pid) } : {}),
                ...(opts.json
                    ? {}
                    : { onReading: (atSec, facts) => out.println(`${atSec.toFixed(1)} s  ${factsLine(facts)}`) }),
            })
        );

        if (opts.json) {
            out.result(report);
            return;
        }

        print(report);
    } catch (error) {
        fail(error);
    }
}

export function registerCallWindowCommand(program: Command): void {
    program
        .command("call-window")
        .description("Show who speaks and who is muted, as the running call's window shows it now")
        .option("--seconds <n>", "read once a second for this long and print each change (1 to 600)")
        .option("--dump <file>", "write the shape of the window here, with names and other private words replaced")
        .option("--pid <n>", "read this app, also while it uses no microphone")
        .option("--json", "print the report as JSON")
        .action(callWindow);
}
