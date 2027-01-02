import { SafeJSON } from "@genesiscz/utils/json";
import { workMethods } from "@genesiscz/utils/work/api";

/** The one example of `--calls`: the help of batch and the README print this line, and a test holds them equal. */
export const BATCH_CALLS = SafeJSON.stringify([{ method: "edit", params: { ref: "w_a", parent: "w_epic" } }], {
    strict: true,
});

export const BATCH_EXAMPLE = `tools work batch --calls '${BATCH_CALLS}' --dry-run`; // check-tool-commands-ignore: toCliCommands makes batch from workApi; a test prints its help

/** Every verb a call may name: each method of `workApi` whose write another call can undo, by its name in the MCP and node REPL doors. */
export function batchVerbs(): string[] {
    return Object.values(workMethods)
        .filter((method) => method.effect === "reversible" && method.name !== "batch")
        .map((method) => method.name);
}

export function batchHelp(): string {
    return [
        "",
        'Each call is {"method": "<verb>", "params": {...}}. The calls run in order and the batch stops at the first one that fails.',
        "params holds what the verb takes as arguments and flags, as camelCase keys: ref, refs (a JSON array), title,",
        "parent, userSees for --user-sees. A verb with a dash is one word here: addMember for add-member.",
        "",
        `Verbs a call may use: ${batchVerbs().join(", ")}.`,
        "",
        "Example (a dry run writes nothing; use real refs):",
        `  ${BATCH_EXAMPLE}`,
        "",
    ].join("\n");
}
