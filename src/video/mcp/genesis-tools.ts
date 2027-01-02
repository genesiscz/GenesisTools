import { toMcpTools } from "@genesiscz/utils/api-descriptor";
import type { ToolEntry } from "@genesiscz/utils/mcp/tool-entry";
import type { LoadedToolGroup } from "@genesiscz/utils/mcp/tool-group";
import { videoApi, videoCalls } from "../lib/api";
import { videoAnswer } from "../lib/render";
import { isMeasureMethod, measureAnswer } from "../measure/render";

/** The `video_*` tools (capability `video`): how an agent without a REPL looks at a video file. */
export function toolGroup(): LoadedToolGroup {
    return {
        entries: Object.fromEntries(
            toMcpTools(videoApi).map(({ name, ...shape }): [string, ToolEntry] => [
                `video_${name}`,
                {
                    ...shape,
                    handler: async (args, context) => {
                        const result = await videoCalls.call(name, args, { ...context });
                        return isMeasureMethod(name) ? measureAnswer(name, result) : videoAnswer(name, result);
                    },
                },
            ])
        ),
    };
}
