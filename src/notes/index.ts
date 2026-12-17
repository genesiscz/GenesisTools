#!/usr/bin/env bun
import { runTool } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { Command } from "commander";
import { exportCommand } from "./commands/export";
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
  [image N: <absolute path of the original file>]
and writes nothing. "export" prints the same text and copies the files into --out, so each
marker names the copy. The order comes from the note body itself.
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
    .description("Print a note with [image N: path] markers that name the original files (writes nothing)")
    .argument("<note>", "title (exact, any case), numeric id from list, or note UUID")
    .option("--since <date>", "print only the part with attachments created on or after YYYY-MM-DD")
    .option("--from-line <n>", "print only from this line (1-based) of the note text")
    .option("--json", "print JSON with the text and the image list")
    .action(showCommand);

program
    .command("export")
    .description("Copy the images of a note into a folder and print the note with markers that name the copies")
    .argument("<note>", "title (exact, any case), numeric id from list, or note UUID")
    .option("-o, --out <dir>", "folder for the copies (default: a new temp folder)")
    .option("--since <date>", "export only the part with attachments created on or after YYYY-MM-DD")
    .option("--from-line <n>", "export only from this line (1-based) of the note text")
    .option("--json", "print JSON with the text and the image list")
    .action(exportCommand);

await runTool(program, { tool: "notes" });
