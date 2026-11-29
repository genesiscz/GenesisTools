#!/usr/bin/env bun
import { runTool } from "@genesiscz/utils/cli";
import { Command, InvalidArgumentError } from "commander";
import { registerHistoryCommand } from "./commands/history";
import { registerSearchCommand } from "./commands/search";

function parsePort(value: string): number {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new InvalidArgumentError(`expected a port number, got "${value}"`);
    }

    return port;
}

const program = new Command()
    .name("heureka")
    .description("Heureka.cz from the terminal: search products and read their price history, through your own browser")
    .option("--json", "Print the result as JSON")
    .option("--no-cache", "Fetch every answer fresh (the fresh answers are still stored for the next run)")
    .option(
        "--port <n>",
        "The browser's debug port (default: the one with a www.heureka.cz tab, else 9222)",
        parsePort
    );

registerSearchCommand(program);
registerHistoryCommand(program);

if (import.meta.main) {
    await runTool(program, { tool: "heureka" });
}
