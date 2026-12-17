#!/usr/bin/env bun
import { runTool } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { Command } from "commander";
import { listCommand } from "./commands/list";
import { showCommand } from "./commands/show";

const program = new Command();

program
    .name(toolCommand("notes"))
    .description("Read Apple Notes with each pasted image in its place (osascript plaintext loses the images).")
    .addHelpText(
        "after",
        `
Why not osascript: "plaintext of note" gives one U+FFFC character where each image was, so an agent
never sees the screenshots. "show" prints the note text with each one replaced by
  [image N: <absolute path>]
and copies the original image files into --out. The order comes from the note body itself.
It reads NoteStore.sqlite read-only and never changes Notes.app.`
    );

program
    .command("list")
    .description("List notes with folder, modified time and attachment count")
    .option("-q, --query <text>", "keep notes whose title or snippet contains this text")
    .option("-n, --limit <n>", "most notes to print", (value) => Number(value), 50)
    .option("--json", "print JSON instead of a table")
    .action(listCommand);

program
    .command("show")
    .description("Print a note with [image N: path] markers and export its images")
    .argument("<note>", "title (exact, any case), numeric id from list, or note UUID")
    .option("-o, --out <dir>", "folder for the exported images (default: a new temp folder)")
    .option("--since <date>", "print only the part with attachments created on or after YYYY-MM-DD")
    .option("--from-line <n>", "print only from this line (1-based) of the note text")
    .option("--json", "print JSON with the text and the image list")
    .action(showCommand);

await runTool(program, { tool: "notes" });
