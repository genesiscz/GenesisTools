#!/usr/bin/env bun

import { runTool } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { Command } from "commander";
import { registerSetupCommands } from "./commands/setup";
import { registerShowCommands } from "./commands/show";
import { registerSteerCommands } from "./commands/steer";

const program = new Command()
    .name(toolCommand("pool"))
    .description(
        "Heavy commands of agents share the Mac: builds step back behind your programs, two jobs never fight for one " +
            "lock, and tests get as many workers as are free. Without a subcommand: who runs and who waits"
    )
    .enablePositionalOptions();

registerShowCommands(program);
registerSteerCommands(program);
registerSetupCommands(program);

await runTool(program, { tool: "pool" });
