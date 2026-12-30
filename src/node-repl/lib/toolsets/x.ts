// lint-rules-ignore: the x toolset lives in its tool; the table loads this module only when a REPL asks for it
import { xApi, xCalls } from "@app/x/lib/api";
import { callsWithSignal } from "@genesiscz/utils/api-descriptor";
import { ReplToolset } from "@genesiscz/utils/repl/toolset";

export class XToolset extends ReplToolset {
    readonly api = xApi;

    async bootstrap(): Promise<Record<string, unknown>> {
        return { x: callsWithSignal(xApi, xCalls) };
    }
}
