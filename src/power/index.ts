#!/usr/bin/env bun

import { runTool } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { Command } from "commander";
import { registerPowerCommands } from "./commands";

const program = new Command()
    .name(toolCommand("power"))
    .description(
        "When heavy work may run on this Mac: the rules for battery, heat, load and somebody at the desk, what waits " +
            "now and why, and a log of what changed"
    );

registerPowerCommands(program);

await runTool(program, { tool: "power" });
