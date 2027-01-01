import { toolCommand } from "@genesiscz/utils/cli/tool-command";

/** Prints what the owner wrote about himself: goals, responsibilities, people, writing style. */
export function brainNotesCommand(): string {
    return toolCommand("brain", "notes");
}
