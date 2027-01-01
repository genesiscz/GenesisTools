#!/usr/bin/env bun

import { runTool } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import { Command } from "commander";
import { CLIPS_REGISTRARS } from "./registrars";

const program = new Command();

program
    .name("clips")
    .description(
        "Turn a Twitch, Kick or YouTube stream into finished 9:16 clips, with an on-device director that proposes the effects"
    );

/**
 * These look after "Stop all" themselves, or are the way to it: the service, a chat that goes on after Go on, the clock,
 * and a post that the site may have already.
 */
const OWN_WAY = new Set([
    ...["serve", "open", "chat", "tick", "work", "stop", "stop-all", "go-on"],
    ...["post", "post-due", "plans", "publishers"],
]);
const name = process.argv[2] ?? "";
const run = () => runTool(program, { tool: "clips", registrars: CLIPS_REGISTRARS });

/** Not every command listens to a signal, so the program ends when its own programs had their time to end. */
function endNow(): void {
    out.log.warn("The person stopped all work, so this ends here. What is finished stays.");

    if (process.listenerCount("SIGTERM") > 0) {
        // pid-verified: process.pid is this process; a command that has something to clear away listens to it.
        process.kill(process.pid, "SIGTERM");
    }

    setTimeout(() => process.exit(1), 1_300);
}

if (OWN_WAY.has(name)) {
    await run();
} else {
    const { workHere } = await import("./lib/work-here");
    await workHere(`${toolCommand("clips")} ${name}`, run, endNow);
}
