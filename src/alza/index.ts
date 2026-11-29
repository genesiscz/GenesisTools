#!/usr/bin/env bun
import { runTool } from "@genesiscz/utils/cli";
import { logger } from "@genesiscz/utils/logger";
import { Command } from "commander";
import { registerAccountCommands } from "./commands/account";
import { registerCatalogCommands } from "./commands/catalog";
import { registerExtraCommands } from "./commands/extras";
import { resolveStorefront } from "./commands/run";
import { alzaRequests } from "./lib/requests";
import { STOREFRONT_IDS } from "./lib/storefront";

const program = new Command()
    .name("alza")
    .description(
        "Alza.cz from the terminal and as an MCP server: search, products, reviews, questions, deals, price history; sign-in, basket, orders, watchdogs"
    )
    .option("--country [id]", `Storefront: ${STOREFRONT_IDS.join(", ")} (default cz)`)
    .option("--json", "Print the result as JSON")
    .option("--no-cache", "Fetch every answer fresh (the fresh answers are still stored for the next run)")
    .hook("preAction", (_program, action) => {
        alzaRequests.enabled = action.optsWithGlobals<{ cache?: boolean }>().cache !== false;
    })
    .hook("postAction", () => {
        logger.debug({ ...alzaRequests.stats }, alzaRequests.summary());
    });

registerCatalogCommands(program);
registerAccountCommands(program);
registerExtraCommands(program);

program
    .command("mcp")
    .description("Start the stdio MCP server (every command as a tool)")
    .option("--raw", "Also list the raw read-only escape hatch (mobile_read)")
    .action(async (flags: { raw?: boolean }, command: Command) => {
        const storefront = await resolveStorefront(command);
        if (!storefront) {
            return;
        }

        const { startMcpServer } = await import("./mcp/server");
        await startMcpServer({ storefront, includeRaw: flags.raw });
    });

if (import.meta.main) {
    await runTool(program, { tool: "alza" });
}
