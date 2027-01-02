#!/usr/bin/env bun

import { runTool } from "@genesiscz/utils/cli";
import type { LazyRegistrar } from "@genesiscz/utils/cli/lazy-registrars";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { Command } from "commander";

const REGISTRARS: LazyRegistrar[] = [
    // First, as in the help. Without a subcommand every tree is loaded, and this one has the action.
    { names: ["missed", "look"], load: async () => (await import("./commands/show")).registerShowCommands },
    { names: ["times"], load: async () => (await import("./commands/times")).registerTimesCommand },
    {
        names: ["off", "yield", "on", "quiet", "away", "away-after", "auto"],
        load: async () => (await import("./commands/steer")).registerSteerCommands,
    },
    { names: ["skip"], load: async () => (await import("./commands/skip")).registerSkipCommand },
    { names: ["trial"], load: async () => (await import("./commands/trial")).registerTrialCommands },
    {
        names: ["install", "uninstall", "doctor", "sampler"],
        load: async () => (await import("./commands/setup")).registerSetupCommands,
    },
];

const program = new Command()
    .name(toolCommand("pool"))
    .description(
        "Heavy commands of agents share the Mac: builds step back behind your programs, two jobs never fight for one " +
            "lock, and tests get as many workers as are free. Without a subcommand: who runs and who waits"
    )
    .enablePositionalOptions();

await runTool(program, { tool: "pool", registrars: REGISTRARS });
