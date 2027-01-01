// lint-rules-ignore: the clips toolset lives in its tool; the table loads this module only when a REPL asks for it
import { clipsApi, clipsCalls } from "@app/clips/lib/agent/api";
import { ReplToolset, type ToolsetContext } from "@genesiscz/utils/repl/toolset";

export class ClipsToolset extends ReplToolset {
    readonly api = clipsApi;

    async bootstrap(ctx: ToolsetContext): Promise<Record<string, unknown>> {
        return {
            clips: clipsCalls({
                show: (path) => ctx.show({ path }),
                say: (text) => ctx.write(text),
            }),
        };
    }
}
