#!/usr/bin/env bun

/**
 * `tools markdown` — work on markdown files.
 *
 *   tools markdown resolve Note.md                     {{kind …}} tokens into include blocks, refreshed on each run
 *   tools markdown resolve Note.md --convert-links     first, a {{lines}} token under every link to source lines
 *   tools markdown resolve Note.md --dry-run           the proposal and its patch, the file untouched
 *   tools markdown tokens                              the kinds a note may carry
 *   tools markdown copy Note.md --for teams            rich text on the clipboard, for pasting into an app
 *
 * The include logic lives in `@genesiscz/utils/markdown/includes` (json2md resolves its documents with
 * the same code); this folder is the door.
 */

import { registerResolveCommand } from "@app/markdown/commands/resolve";
import { registerTokensCommand } from "@app/markdown/commands/tokens";
import { runTool } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { registerRichCopyCommand } from "@genesiscz/utils/markdown/rich/cli";
import { Command } from "commander";

const program = new Command();

program
    .name("markdown")
    .description(
        "Markdown files: resolve {{kind …}} tokens into re-resolvable excerpts, and copy markdown as rich text for an app"
    );

registerResolveCommand(program);
registerTokensCommand(program);
registerRichCopyCommand(program, { tool: toolCommand("markdown") });

async function main(): Promise<void> {
    await runTool(program, { tool: "markdown" });
}

main();
