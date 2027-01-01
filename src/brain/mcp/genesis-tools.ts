/** The `brain_*` MCP tools: the two reads an agent needs. An agent is a model, so it gets what a model may read. */
import { jsonSchemaOf } from "@genesiscz/utils/api-descriptor";
import type { ToolEntry } from "@genesiscz/utils/mcp/tool-entry";
import type { LoadedToolGroup } from "@genesiscz/utils/mcp/tool-group";
import { type BrainMethodName, brainMethods } from "../lib/api";
import { brainText } from "../lib/render";
import { Brain, type BrainResults } from "../lib/service";
import { BrainRefusal } from "../lib/types";

function tool<M extends BrainMethodName>(method: M): ToolEntry {
    return {
        description: brainMethods[method].doc,
        inputSchema: { ...jsonSchemaOf(brainMethods[method].params) },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        async handler(args) {
            try {
                const result: BrainResults[M] = await new Brain({ reader: "model" }).call(method, args);
                return brainText[method](result);
            } catch (error) {
                if (error instanceof BrainRefusal) {
                    return { text: [error.message, error.fix].filter(Boolean).join(" "), isError: true };
                }

                throw error;
            }
        },
    };
}

export function toolGroup(): LoadedToolGroup {
    return { entries: { brain_ask: tool("ask"), brain_notes: tool("notes") } };
}
