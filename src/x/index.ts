#!/usr/bin/env bun
import { enhanceHelp, runTool } from "@genesiscz/utils/cli";
import { Command } from "commander";
import { registerApiCommands } from "./commands/api";
import { registerLoginCommand } from "./commands/login";

const program = new Command()
    .name("x")
    .description(
        "Read X (Twitter) posts from a link: what they answer, the thread, the quote, the replies, and the videos and photos as files. No account needed for public posts."
    );

registerApiCommands(program);
registerLoginCommand(program);
enhanceHelp(program);

if (import.meta.main) {
    await runTool(program, { tool: "x" });
}
