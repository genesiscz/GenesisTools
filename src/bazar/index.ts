import { BAZAR_VERSION } from "@app/bazar/lib/version";
import { runTool } from "@genesiscz/utils/cli";
import type { LazyRegistrar } from "@genesiscz/utils/cli/lazy-registrars";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import * as p from "@genesiscz/utils/prompts/p";
import { clackBackend } from "@genesiscz/utils/prompts/p/clack-backend";
import { Command } from "commander";

const REGISTRARS: LazyRegistrar[] = [
    {
        names: ["run"],
        load: async () => (await import("@app/bazar/commands/run")).registerRunCommand,
    },
    {
        names: ["brief", "changes", "runs", "show", "listings", "sources"],
        load: async () => (await import("@app/bazar/commands/read")).registerReadCommands,
    },
    {
        names: ["verdict", "cursor"],
        load: async () => (await import("@app/bazar/commands/verdict")).registerVerdictCommands,
    },
    {
        names: ["detail", "diff", "ladder"],
        load: async () => (await import("@app/bazar/commands/tools")).registerToolCommands,
    },
    {
        names: ["requests"],
        load: async () => (await import("@app/bazar/commands/requests")).registerRequestCommands,
    },
    {
        names: ["notify", "doctor", "config", "daemon", "prune"],
        load: async () => (await import("@app/bazar/commands/admin")).registerAdminCommands,
    },
];

p.setBackend(clackBackend);

const program = new Command()
    .name("bazar")
    .description(
        "Marketplace monitor for Bazos.cz, Sbazar.cz and Datart.cz: history, classification, agent brief, notifications"
    )
    .version(BAZAR_VERSION)
    .addHelpText(
        "after",
        `
Agent loop:
  ${toolCommand("bazar run", "--profile", "ps5", "--trigger", "skill", "--max-age", "10m", "--json")}
  ${toolCommand("bazar brief", "--profile", "ps5", "--cursor", "monitor-ps5", "--save", "--json")}
  ${toolCommand("bazar verdict apply", "--profile", "ps5", "--author", "agent:<model>", "--file", "verdicts.json")}
  ${toolCommand("bazar cursor ack", "monitor-ps5", "--event", "<next.ackEventId>")}`
    );

await runTool(program, { tool: "bazar", registrars: REGISTRARS });
