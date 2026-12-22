import { runTool } from "@genesiscz/utils/cli";
import { requestedCommandFromArgv } from "@genesiscz/utils/cli/lazy-registrars";
import { Command } from "commander";
import { errorJSON, errorText } from "./lib/shared";
import { MEETINGS_REGISTRARS } from "./registrars";

// The Meetings window starts this CLI through Foundation's Process, which hands every argument over decomposed (NFD):
// an answer "Martin Foltýn" arrived as "y" plus a combining accent and became a second speaker beside the composed one
// (2026-11-09). Names and answers are stored composed (NFC), whoever calls. A source's speaker labels are composed
// when it loads (`meetingSource` in lib/sources.ts), so a composed --label still matches them. A file path stays
// valid: APFS and HFS+ find a file by either form.
process.argv = process.argv.map((arg) => arg.normalize("NFC"));

const program = new Command();
program
    .name("meetings")
    .description("Meetings as one record each: projects, the transcript dictionary, recording and review");

// Commander handles root help before reporting an unknown operand. A caller probing
// a missing command must be able to distinguish that from successful command help.
const requested = requestedCommandFromArgv(process.argv);
const args = process.argv.slice(2);
const helpAt = args.findIndex((arg) => arg === "--help" || arg === "-h");
// The scan for a command stops at a help flag, so a name written after it is read here.
const named = requested ?? args.slice(helpAt + 1).find((arg) => !arg.startsWith("-"));

if (helpAt >= 0 && named && named !== "help" && !MEETINGS_REGISTRARS.some((entry) => entry.names.includes(named))) {
    program.error(`error: unknown command '${named}'`, { code: "commander.unknownCommand" });
}

await runTool(program, {
    tool: "meetings",
    registrars: MEETINGS_REGISTRARS,
    formatError: (error) => ({ message: `${errorJSON(error)}\nERROR: ${errorText(error)}` }),
});
