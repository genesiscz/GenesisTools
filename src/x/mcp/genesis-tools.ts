import { toMcpTools } from "@genesiscz/utils/api-descriptor";
import type { ToolEntry } from "@genesiscz/utils/mcp/tool-entry";
import type { LoadedToolGroup } from "@genesiscz/utils/mcp/tool-group";
import { xApi, xCalls } from "../lib/api";
import { answerOf } from "../lib/render";

/** The `x_*` tools (capability `x`): the same calls as `tools x`, answered as the text the CLI prints. */
export function toolGroup(): LoadedToolGroup {
    return {
        entries: Object.fromEntries(
            toMcpTools(xApi).map(({ name, description, inputSchema, annotations }): [string, ToolEntry] => [
                `x_${name}`,
                {
                    description,
                    inputSchema,
                    annotations,
                    handler: async (args, context) => {
                        const result = await xCalls.call(name, args, { signal: context?.signal });
                        const { text, empty } = answerOf(name, result);
                        return { text, isError: empty };
                    },
                },
            ])
        ),
    };
}
