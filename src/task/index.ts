#!/usr/bin/env bun

import { registerCleanCommand } from "@app/task/commands/clean";
import { registerConfigCommand } from "@app/task/commands/config";
import { registerDashboardCommand } from "@app/task/commands/dashboard";
import { registerGetCommand } from "@app/task/commands/get";
import { registerLogsCommand } from "@app/task/commands/logs";
import { registerRunCommand } from "@app/task/commands/run";
import { registerSessionsCommand } from "@app/task/commands/sessions";
import { registerStopCommand } from "@app/task/commands/stop";
import { registerTailCommand } from "@app/task/commands/tail";
import { registerWaitCommand } from "@app/task/commands/wait";
import { runTool } from "@genesiscz/utils/cli";
import { Command } from "commander";

const program = new Command();

program
    .name("task")
    .description("PTY-aware command wrapper with ordered log capture for agents")
    .option(
        "--session <name>",
        "Session name (exact, or the one name that contains it; stop and clean take the exact name)"
    )
    .option("-v, --verbose", "Verbose logging");

registerRunCommand(program);
registerGetCommand(program);
registerLogsCommand(program);
registerTailCommand(program);
registerWaitCommand(program);
registerConfigCommand(program);
registerSessionsCommand(program);
registerStopCommand(program);
registerCleanCommand(program);
registerDashboardCommand(program);

await runTool(program, { tool: "task" });
