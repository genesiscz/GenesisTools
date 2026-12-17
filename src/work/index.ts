#!/usr/bin/env bun

import { runTool } from "@genesiscz/utils/cli";
import type { LazyRegistrar } from "@genesiscz/utils/cli/lazy-registrars";
import { Command } from "commander";
import { registerWorkCommands } from "./commands/register";

const program = new Command()
    .name("work")
    .description("One store of work items: handoffs, tasks, spotted items, epics, todos, with references between them");

/**
 * The dashboard tree builds a DashboardApp and the connector tree loads the vault, so each loads only when argv asks
 * for it (or for help).
 */
const WORK_REGISTRARS: LazyRegistrar[] = [
    { names: ["dashboard", "ui"], load: async () => (await import("./commands/dashboard")).registerDashboardCommand },
    { names: ["connector"], load: async () => (await import("./commands/connector")).registerConnectorCommand },
    { names: ["client"], load: async () => (await import("./commands/client")).registerClientCommand },
    { names: ["serve"], load: async () => (await import("./commands/serve")).registerServeCommand },
];

registerWorkCommands(program);

await runTool(program, { tool: "work", registrars: WORK_REGISTRARS });
